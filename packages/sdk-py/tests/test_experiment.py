"""Unit tier of ``run_experiment`` (#79): the engine is a routing stub over the transport seam."""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest

from looptrace import (
    EXPERIMENT_RUN_ATTRIBUTE,
    ExperimentError,
    ExperimentItem,
    LoopTraceError,
    Metric,
    MetricScore,
    TaskResult,
    run_experiment,
)
from looptrace.client import Response

Handler = Callable[[Any, Mapping[str, list[str]]], tuple[int, Any]]


@dataclass
class EngineStub:
    """Answers each (method, path) from a handler and records what was sent."""

    item_count: int = 3
    runs: list[dict[str, Any]] = field(default_factory=list)
    posted: list[list[dict[str, Any]]] = field(default_factory=list)
    calls: list[tuple[str, str]] = field(default_factory=list)
    evaluations: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    base_path: str = "/v1"

    def dataset(self) -> dict[str, Any]:
        items = [
            {"traceId": f"item-{i}", "inputSnapshot": f"input {i}", "split": "fixed", "createdAt": "t"}
            for i in range(self.item_count)
        ]
        return {"id": "ds-1", "name": "cases", "createdAt": "t", "version": 7, "items": items}

    def route(self, method: str, path: str, body: Any, query: Mapping[str, list[str]]) -> tuple[int, Any]:
        run = {"id": "run-new", "status": "running", "variant": {"name": "candidate"}, "datasetVersion": 7}
        if (method, path) == ("GET", "/v1/datasets"):
            return 200, {"datasets": [{"id": "ds-1", "name": "cases", "version": 7}]}
        if (method, path) == ("GET", "/v1/datasets/ds-1"):
            return 200, self.dataset()
        if (method, path) == ("GET", "/v1/evaluators"):
            return 200, {"evaluators": [{"id": "ev-1", "name": "judge"}]}
        if (method, path) == ("POST", "/v1/evaluators/ev-1/run"):
            return 202, {"id": "job-1", "status": "queued"}
        if (method, path) == ("GET", "/v1/evaluator-run-jobs/job-1"):
            return 200, {"id": "job-1", "status": "completed"}
        if method == "GET" and path.startswith("/v1/traces/"):
            return 200, {"evaluations": self.evaluations.get(path.rsplit("/", 1)[1], [])}
        if (method, path) == ("GET", "/v1/experiment-runs"):
            return 200, {"runs": self.runs}
        if (method, path) == ("POST", "/v1/experiment-runs"):
            return 200, run
        if (method, path) == ("POST", "/v1/experiment-runs/run-new/items"):
            self.posted.append(body["items"])
            return 200, {"accepted": len(body["items"]), "run": run}
        if (method, path) == ("POST", "/v1/experiment-runs/run-new/finish"):
            return 200, {**run, "status": "completed"}
        if (method, path) == ("GET", "/v1/experiment-runs/paired-comparison"):
            return 200, {"baselineRunId": query["baseline"][0], "query": {k: v[0] for k, v in query.items()}}
        return 404, {"code": "NOT_FOUND", "message": f"{method} {path}"}

    def __call__(
        self, *, url: str, method: str, headers: Mapping[str, str], body: bytes, timeout: float
    ) -> Response:
        parts = urlsplit(url)
        self.calls.append((method, parts.path))
        # An edge serves the engine under its own root; route as the engine sees the path.
        engine_path = "/v1" + parts.path.removeprefix(self.base_path)
        status, answer = self.route(
            method, engine_path, json.loads(body) if body else None, parse_qs(parts.query)
        )
        return Response(status, {}, json.dumps(answer).encode("utf-8"))

    @property
    def results(self) -> list[dict[str, Any]]:
        return [r for batch in self.posted for r in batch]


def _base(stub: EngineStub, **extra: Any) -> dict[str, Any]:
    return {
        "base_url": "http://engine.test",
        "api_key": "looptrace_live_x",
        "dataset": "cases",
        "variant": "candidate",
        "transport": stub,
        **extra,
    }


def test_never_runs_more_tasks_at_once_than_the_concurrency_limit() -> None:
    stub = EngineStub(item_count=6)
    lock = threading.Lock()
    in_flight = peak = 0

    def task(item: ExperimentItem) -> str:
        nonlocal in_flight, peak
        with lock:
            in_flight += 1
            peak = max(peak, in_flight)
        time.sleep(0.02)
        with lock:
            in_flight -= 1
        return "ok"

    run_experiment(**_base(stub, task=task, concurrency=2))
    assert peak == 2
    assert len(stub.results) == 6


def test_an_item_whose_metric_raises_is_failed_with_the_metric_error_and_every_item_is_posted() -> None:
    stub = EngineStub()

    def strict(item: ExperimentItem, output: Any) -> float:
        if item.trace_id == "item-1":
            raise KeyError("expected")
        return 1.0

    result = run_experiment(
        **_base(stub, task=lambda item: item.input or "", metrics=[Metric("strict", strict)])
    )
    failed = [r for r in stub.results if "error" in r]
    assert failed == [
        {
            "datasetItemTraceId": "item-1",
            "passed": False,
            "latencyMs": failed[0]["latencyMs"],
            "output": "input 1",
            "error": "metric strict failed: 'expected'",
        }
    ]
    assert len(result.items) == 3


def test_an_item_whose_task_raises_is_failed_with_the_message() -> None:
    stub = EngineStub(item_count=2)

    def task(item: ExperimentItem) -> str:
        if item.trace_id == "item-0":
            raise RuntimeError("model refused the prompt")
        return "fine"

    run_experiment(**_base(stub, task=task))
    by_item = {r["datasetItemTraceId"]: r for r in stub.results}
    assert by_item["item-0"]["passed"] is False
    assert by_item["item-0"]["error"] == "model refused the prompt"
    assert by_item["item-1"]["passed"] is True


def test_an_item_passes_only_when_every_metric_passes_and_scores_their_mean() -> None:
    stub = EngineStub(item_count=1)
    result = TaskResult(output={"answer": 42}, cost_usd=0.5, model="m", prompt_tokens=3)
    run_experiment(
        **_base(
            stub,
            task=lambda item: result,
            metrics=[
                Metric("high", lambda item, output: 0.9),
                Metric("low", lambda item, output: MetricScore(0.3, passed=True)),
                Metric("strict", lambda item, output: 0.6, threshold=0.8),
            ],
        )
    )
    posted = stub.results[0]
    assert posted["passed"] is False
    assert posted["score"] == pytest.approx(0.6)
    assert posted["output"] == '{"answer": 42}'
    assert (posted["costUsd"], posted["model"], posted["promptTokens"]) == (0.5, "m", 3)


def test_results_are_posted_in_batches() -> None:
    stub = EngineStub(item_count=5)
    run_experiment(**_base(stub, task=lambda item: "x", batch_size=2))
    assert [len(b) for b in stub.posted] == [2, 2, 1]


def test_compares_with_the_newest_finished_run_of_the_baseline_variant_with_the_margins() -> None:
    def run(run_id: str, created: str, **extra: Any) -> dict[str, Any]:
        return {
            "id": run_id,
            "variant": {"name": "baseline"},
            "datasetVersion": 7,
            "status": "completed",
            "createdAt": created,
            **extra,
        }

    stub = EngineStub(
        runs=[
            run("old", "2026-12-01"),
            run("newest", "2026-12-20"),
            run("running", "2026-12-27", status="running"),
            run("other-version", "2026-12-26", datasetVersion=6),
        ]
    )
    result = run_experiment(
        **_base(stub, task=lambda item: "x", baseline_variant="baseline", margins={"pass_rate": 0.05})
    )
    assert result.comparison is not None
    assert result.comparison["query"] == {
        "baseline": "newest",
        "candidate": "run-new",
        "passRateMargin": "0.05",
    }


def test_the_engine_paths_follow_the_base_path_of_an_edge() -> None:
    stub = EngineStub(item_count=1, base_path="/v1/lens")
    run_experiment(**_base(stub, task=lambda item: "x", base_path="/v1/lens"))
    assert stub.calls[0] == ("GET", "/v1/lens/datasets")


def test_a_refusal_of_the_engine_is_a_loop_trace_error() -> None:
    stub = EngineStub()
    original = stub.route

    def conflict(method: str, path: str, body: Any, query: Mapping[str, list[str]]) -> tuple[int, Any]:
        if (method, path) == ("POST", "/v1/experiment-runs"):
            return 409, {"code": "DATASET_VERSION_CONFLICT", "message": "the dataset is at version 7, not 6"}
        return original(method, path, body, query)

    stub.route = conflict  # type: ignore[method-assign]
    ran: list[str] = []

    def task(item: ExperimentItem) -> str:
        ran.append(item.trace_id)
        return "x"

    with pytest.raises(LoopTraceError) as err:
        run_experiment(**_base(stub, task=task, dataset_version=6))
    assert err.value.code == "DATASET_VERSION_CONFLICT"
    assert ran == []


@pytest.mark.parametrize(
    ("extra", "code"),
    [
        ({"concurrency": 0}, "INVALID_OPTIONS"),
        ({"variant": " "}, "INVALID_OPTIONS"),
        ({"batch_size": 501}, "INVALID_OPTIONS"),
        ({"evaluators": ["judge"]}, "INVALID_OPTIONS"),
        ({"baseline_run_id": "a", "baseline_variant": "b"}, "INVALID_OPTIONS"),
        ({"margins": {"passRate": 0.1}}, "INVALID_OPTIONS"),
        ({"dataset": "missing"}, "DATASET_NOT_FOUND"),
        ({"baseline_variant": "nobody"}, "BASELINE_NOT_FOUND"),
    ],
)
def test_refusals_of_the_runner_come_before_any_run_is_created(extra: dict[str, Any], code: str) -> None:
    stub = EngineStub()
    with pytest.raises(ExperimentError) as err:
        run_experiment(**{**_base(stub, task=lambda item: "x"), **extra})
    assert err.value.code == code
    assert ("POST", "/v1/experiment-runs") not in stub.calls


class FakeSpan:
    def __init__(self, trace_id: int, attributes: Mapping[str, Any]) -> None:
        self.trace_id = trace_id
        self.attributes = dict(attributes)

    def get_span_context(self) -> FakeSpan:
        return self


@dataclass
class FakeTracer:
    """The duck-typed part of an OpenTelemetry tracer the runner uses."""

    spans: list[FakeSpan] = field(default_factory=list)

    @contextmanager
    def start_as_current_span(self, name: str, attributes: Mapping[str, Any]) -> Iterator[FakeSpan]:
        span = FakeSpan(len(self.spans) + 1, attributes)
        self.spans.append(span)
        yield span


def test_each_item_runs_under_a_span_of_the_run_and_evaluators_score_its_trace() -> None:
    stub = EngineStub(item_count=2)
    stub.evaluations = {format(1, "032x"): [{"name": "judge", "score": 1.0}]}
    tracer = FakeTracer()
    flushed: list[bool] = []
    result = run_experiment(
        **_base(
            stub,
            task=lambda item: "x",
            tracer=tracer,
            flush=lambda: flushed.append(True),
            evaluators=["judge"],
        )
    )
    assert [s.attributes[EXPERIMENT_RUN_ATTRIBUTE] for s in tracer.spans] == ["run-new", "run-new"]
    assert flushed == [True]
    outcomes = {o.trace_id: o for o in result.items}
    assert outcomes[format(1, "032x")].passed is True
    second = outcomes[format(2, "032x")]
    assert second.passed is False
    assert second.error == f"evaluator judge wrote no score for trace {format(2, '032x')}"
