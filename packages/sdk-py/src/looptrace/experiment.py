"""``run_experiment`` (#79): run a task over a dataset from code and get the paired comparison.

The task runs once per dataset item (at most ``concurrency`` at once, on threads); each item's output,
score, cost and latency is posted as an external run (``POST /v1/experiment-runs``, ``/items`` in
batches, ``/finish``), and the finished run is compared item by item with a baseline run
(``GET /v1/experiment-runs/paired-comparison``).

Every item ends up in the run: a task (or a metric) that raises is stored as a failed item carrying
the error message, never dropped. With an OpenTelemetry ``tracer``, each item runs under a span that
carries the run id and the dataset item, so the item's trace is found from the experiment with the
span-query ``attr:looptrace.experiment.run_id=<run id>``. Stdlib only: the tracer is duck-typed.
"""

from __future__ import annotations

import json
import time
import urllib.parse
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Literal, cast

from .client import DEFAULT_TIMEOUT_SECONDS, Transport, _parse_json_body, _to_error, urllib_transport
from .errors import LoopTraceBaseError, LoopTraceSerializationError

EXPERIMENT_RUN_ATTRIBUTE = "looptrace.experiment.run_id"
"""The span attribute that names the experiment run an item span belongs to."""
EXPERIMENT_ITEM_ATTRIBUTE = "looptrace.experiment.dataset_item_trace_id"
"""The span attribute that names the dataset item (its trace id) an item span ran."""
EXPERIMENT_VARIANT_ATTRIBUTE = "looptrace.experiment.variant"
"""The span attribute that names the variant an item span ran."""

DEFAULT_PASS_THRESHOLD = 0.5
"""A metric or evaluator score at or above this passes, unless the metric says otherwise."""

_MAX_BATCH_SIZE = 500
_OUTPUT_MAX = 256 * 1024
_ERROR_MAX = 8192
_VARIANT_MAX = 120
_EVALUATOR_POLL_SECONDS = 0.5
_EVALUATOR_TIMEOUT_SECONDS = 300.0

ExperimentErrorCode = Literal[
    "INVALID_OPTIONS", "DATASET_NOT_FOUND", "EVALUATOR_NOT_FOUND", "BASELINE_NOT_FOUND"
]


class ExperimentError(LoopTraceBaseError):
    """A refusal of the runner itself; refusals of the engine stay :class:`LoopTraceError`."""

    def __init__(self, code: ExperimentErrorCode, message: str) -> None:
        super().__init__(f"[{code}] {message}")
        self.code = code
        self.message = message


@dataclass(frozen=True)
class ExperimentItem:
    """One dataset item, as the task and the metrics receive it."""

    trace_id: str
    input: str | None
    output_snapshot: str | None
    expected: Any
    metadata: Mapping[str, Any] | None
    split: str


@dataclass(frozen=True)
class TaskResult:
    """What a task may return instead of a bare string: the output plus what it cost.

    An ``output`` that is not a string is stored as its JSON.
    """

    output: Any
    cost_usd: float | None = None
    model: str | None = None
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    total_tokens: int | None = None


@dataclass(frozen=True)
class MetricScore:
    """A metric's answer with its own verdict (a bare float passes at ``threshold``)."""

    score: float
    passed: bool | None = None


MetricFn = Callable[[ExperimentItem, Any], "float | MetricScore"]


@dataclass(frozen=True)
class Metric:
    """A function that scores one item's output: ``score(item, output) -> float | MetricScore``."""

    name: str
    score: MetricFn
    threshold: float = DEFAULT_PASS_THRESHOLD


@dataclass
class ItemScore:
    name: str
    score: float
    passed: bool


@dataclass
class ItemOutcome:
    """What one item came to, as the runner posted it, plus the trace it ran under."""

    dataset_item_trace_id: str
    passed: bool
    latency_ms: int
    trace_id: str | None = None
    output: str | None = None
    score: float | None = None
    scores: list[ItemScore] = field(default_factory=list)
    cost_usd: float | None = None
    error: str | None = None


@dataclass(frozen=True)
class ExperimentResult:
    """The finished run, every item's outcome, and the comparison (``None`` without a baseline)."""

    run: dict[str, Any]
    items: list[ItemOutcome]
    comparison: dict[str, Any] | None


_MARGIN_PARAMS = {
    "pass_rate": "passRateMargin",
    "score": "scoreMargin",
    "cost_usd": "costMargin",
    "latency_ms": "latencyMargin",
}


class _Api:
    """The few engine calls an experiment makes, over the same transport and errors as ``record_run``."""

    def __init__(
        self, base_url: str, api_key: str, base_path: str, timeout: float, transport: Transport
    ) -> None:
        self._root = f"{base_url.rstrip('/')}{base_path.rstrip('/')}"
        self._headers = {"authorization": f"Bearer {api_key}", "content-type": "application/json"}
        self._timeout = timeout
        self._send = transport

    def call(self, method: str, path: str, body: Any = None, query: Mapping[str, Any] | None = None) -> Any:
        # ``path`` is engine-relative (``/v1/...``): its ``/v1`` root becomes ``base_path``.
        url = f"{self._root}{path.removeprefix('/v1')}"
        if query:
            url += "?" + urllib.parse.urlencode({k: v for k, v in query.items() if v is not None})
        try:
            data = json.dumps(body).encode("utf-8") if body is not None else b""
        except (TypeError, ValueError) as exc:
            raise LoopTraceSerializationError(f"experiment payload is not JSON-serializable: {exc}") from exc
        response = self._send(url=url, method=method, headers=self._headers, body=data, timeout=self._timeout)
        if 200 <= response.status < 300:
            return _parse_json_body(response.body)
        raise _to_error(response)


def _quote(segment: str) -> str:
    return urllib.parse.quote(segment, safe="")


def _message_of(exc: BaseException) -> str:
    text = str(exc) or type(exc).__name__
    return text[:_ERROR_MAX]


def _output_text(output: Any) -> str | None:
    if output is None:
        return None
    text = output if isinstance(output, str) else json.dumps(output, default=str)
    return text[:_OUTPUT_MAX]


def _validate(variant: str, concurrency: int, batch_size: int, evaluators: Sequence[str], flush: Any) -> str:
    name = variant.strip()
    if not name or len(name) > _VARIANT_MAX:
        raise ExperimentError("INVALID_OPTIONS", f"variant is 1 to {_VARIANT_MAX} characters")
    if isinstance(concurrency, bool) or not isinstance(concurrency, int) or concurrency < 1:
        raise ExperimentError(
            "INVALID_OPTIONS", f"concurrency is a whole number of at least 1, not {concurrency!r}"
        )
    if (
        isinstance(batch_size, bool)
        or not isinstance(batch_size, int)
        or not 1 <= batch_size <= _MAX_BATCH_SIZE
    ):
        raise ExperimentError("INVALID_OPTIONS", f"batch_size is 1 to {_MAX_BATCH_SIZE}, not {batch_size!r}")
    if evaluators and flush is None:
        raise ExperimentError(
            "INVALID_OPTIONS", "evaluators score the item's spans, so they need a tracer and flush"
        )
    return name


def _dataset_by_name(api: _Api, name: str) -> dict[str, Any]:
    listed = api.call("GET", "/v1/datasets")
    for dataset in listed.get("datasets", []):
        if dataset.get("name") == name:
            return cast("dict[str, Any]", api.call("GET", f"/v1/datasets/{_quote(dataset['id'])}"))
    raise ExperimentError("DATASET_NOT_FOUND", f'no dataset is named "{name}"')


def _evaluator_ids(api: _Api, names: Sequence[str]) -> dict[str, str]:
    if not names:
        return {}
    listed = api.call("GET", "/v1/evaluators").get("evaluators", [])
    ids: dict[str, str] = {}
    for name in names:
        found = next((e for e in listed if e.get("name") == name), None)
        if found is None:
            raise ExperimentError("EVALUATOR_NOT_FOUND", f'no evaluator is named "{name}"')
        ids[name] = cast("str", found["id"])
    return ids


def _baseline_run_id(
    api: _Api, run_id: str | None, variant: str | None, dataset: Mapping[str, Any], version: int
) -> str | None:
    if run_id is not None:
        return cast("str", api.call("GET", f"/v1/experiment-runs/{_quote(run_id)}")["id"])
    if variant is None:
        return None
    runs = api.call("GET", "/v1/experiment-runs", query={"datasetId": dataset["id"]}).get("runs", [])
    matching = [
        r
        for r in runs
        if (r.get("variant") or {}).get("name") == variant
        and r.get("datasetVersion") == version
        and r.get("status") != "running"
    ]
    if not matching:
        raise ExperimentError(
            "BASELINE_NOT_FOUND",
            f'no finished run of variant "{variant}" over dataset "{dataset["name"]}" version {version}',
        )
    return cast("str", max(matching, key=lambda r: str(r.get("createdAt", "")))["id"])


def _to_item(raw: Mapping[str, Any]) -> ExperimentItem:
    metadata = raw.get("metadata")
    return ExperimentItem(
        trace_id=cast("str", raw["traceId"]),
        input=raw.get("inputSnapshot"),
        output_snapshot=raw.get("outputSnapshot"),
        expected=raw.get("expected"),
        metadata=metadata if isinstance(metadata, Mapping) else None,
        split=cast("str", raw.get("split", "fixed")),
    )


def _metric_score(metric: Metric, value: float | MetricScore) -> ItemScore:
    if isinstance(value, MetricScore):
        score, passed = float(value.score), value.passed
    elif isinstance(value, int | float) and not isinstance(value, bool):
        score, passed = float(value), None
    else:
        raise TypeError(f"metric {metric.name} returned {type(value).__name__}, not a float or MetricScore")
    if score != score or score in (float("inf"), float("-inf")):
        raise ValueError(f"metric {metric.name} returned a score that is not a finite number")
    return ItemScore(metric.name, score, passed if passed is not None else score >= metric.threshold)


@dataclass
class _ItemRun:
    outcome: ItemOutcome
    result: TaskResult | None = None


def _span_trace_id(span: Any) -> str | None:
    get_context = getattr(span, "get_span_context", None)
    context = get_context() if callable(get_context) else None
    trace_id = getattr(context, "trace_id", 0)
    return format(trace_id, "032x") if isinstance(trace_id, int) and trace_id != 0 else None


def _run_task(task: Callable[[ExperimentItem], str | TaskResult], item: ExperimentItem) -> TaskResult:
    raw = task(item)
    return raw if isinstance(raw, TaskResult) else TaskResult(output=raw)


def _run_item(
    item: ExperimentItem,
    task: Callable[[ExperimentItem], str | TaskResult],
    metrics: Sequence[Metric],
    tracer: Any,
    run_id: str,
    variant: str,
) -> _ItemRun:
    trace_id: str | None = None
    started = time.perf_counter()
    try:
        if tracer is None:
            result = _run_task(task, item)
        else:
            attributes = {
                EXPERIMENT_RUN_ATTRIBUTE: run_id,
                EXPERIMENT_ITEM_ATTRIBUTE: item.trace_id,
                EXPERIMENT_VARIANT_ATTRIBUTE: variant,
            }
            # The span records the exception and its status when the task raises.
            with tracer.start_as_current_span("experiment.item", attributes=attributes) as span:
                trace_id = _span_trace_id(span)
                result = _run_task(task, item)
    except Exception as exc:
        latency = round((time.perf_counter() - started) * 1000)
        return _ItemRun(ItemOutcome(item.trace_id, False, latency, trace_id=trace_id, error=_message_of(exc)))
    latency = round((time.perf_counter() - started) * 1000)

    outcome = ItemOutcome(
        item.trace_id,
        True,
        latency,
        trace_id=trace_id,
        output=_output_text(result.output),
        cost_usd=result.cost_usd,
    )
    for metric in metrics:
        try:
            outcome.scores.append(_metric_score(metric, metric.score(item, result.output)))
        except Exception as exc:
            outcome.passed = False
            outcome.error = f"metric {metric.name} failed: {_message_of(exc)}"[:_ERROR_MAX]
            break
    return _ItemRun(outcome, result)


def _wait_for_job(api: _Api, job_id: str) -> None:
    deadline = time.monotonic() + _EVALUATOR_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        job = api.call("GET", f"/v1/evaluator-run-jobs/{_quote(job_id)}")
        if job.get("status") == "failed":
            raise LoopTraceBaseError(f"evaluator run failed: {job.get('errorMessage') or 'unknown error'}")
        if job.get("status") == "completed":
            return
        time.sleep(_EVALUATOR_POLL_SECONDS)
    raise LoopTraceBaseError(
        f"evaluator run job {job_id} did not finish within {_EVALUATOR_TIMEOUT_SECONDS}s"
    )


def _score_with_evaluators(api: _Api, runs: Sequence[_ItemRun], ids: Mapping[str, str]) -> None:
    scored = [r for r in runs if r.outcome.error is None and r.outcome.trace_id is not None]
    trace_ids = [cast("str", r.outcome.trace_id) for r in scored]
    if not trace_ids:
        return
    for evaluator_id in ids.values():
        job = api.call("POST", f"/v1/evaluators/{_quote(evaluator_id)}/run", {"traceIds": trace_ids})
        _wait_for_job(api, cast("str", job["id"]))
    for run in scored:
        tree = api.call("GET", f"/v1/traces/{_quote(cast('str', run.outcome.trace_id))}")
        verdicts = {e.get("name"): e for e in tree.get("evaluations") or []}
        for name in ids:
            score = (verdicts.get(name) or {}).get("score")
            if not isinstance(score, int | float) or isinstance(score, bool):
                run.outcome.passed = False
                run.outcome.error = f"evaluator {name} wrote no score for trace {run.outcome.trace_id}"
                break
            run.outcome.scores.append(ItemScore(name, float(score), score >= DEFAULT_PASS_THRESHOLD))


def _settle(outcome: ItemOutcome) -> None:
    if outcome.error is not None:
        outcome.passed = False
        return
    outcome.passed = all(s.passed for s in outcome.scores)
    if outcome.scores:
        outcome.score = sum(s.score for s in outcome.scores) / len(outcome.scores)


def _to_result(run: _ItemRun) -> dict[str, Any]:
    o, r = run.outcome, run.result
    body: dict[str, Any] = {
        "datasetItemTraceId": o.dataset_item_trace_id,
        "passed": o.passed,
        "latencyMs": o.latency_ms,
    }
    optional: dict[str, Any] = {
        "score": o.score,
        "costUsd": o.cost_usd,
        "output": o.output,
        "model": r.model if r else None,
        "promptTokens": r.prompt_tokens if r else None,
        "completionTokens": r.completion_tokens if r else None,
        "totalTokens": r.total_tokens if r else None,
        "error": o.error,
    }
    body.update({k: v for k, v in optional.items() if v is not None})
    return body


def run_experiment(
    *,
    base_url: str,
    api_key: str,
    dataset: str,
    variant: str,
    task: Callable[[ExperimentItem], str | TaskResult],
    dataset_version: int | None = None,
    name: str | None = None,
    metrics: Sequence[Metric] = (),
    evaluators: Sequence[str] = (),
    concurrency: int = 4,
    baseline_run_id: str | None = None,
    baseline_variant: str | None = None,
    margins: Mapping[str, float] | None = None,
    held_out: Mapping[str, Any] | None = None,
    tracer: Any = None,
    flush: Callable[[], Any] | None = None,
    batch_size: int = 100,
    base_path: str = "/v1",
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    transport: Transport | None = None,
) -> ExperimentResult:
    """Run ``task`` over every item of ``dataset`` and compare the run with a baseline.

    Args:
        dataset: the dataset's name; ``dataset_version`` refuses the run unless it is still at it.
        variant: the variant this run is; ``name`` defaults to it.
        task: ``task(item) -> str | TaskResult``, called on a worker thread. A raise fails that item only.
        metrics: functions that score each output; an item passes when every score passes.
        evaluators: names of the workspace's evaluators to score each item's trace with (needs
            ``tracer`` and ``flush``, e.g. ``TracerProvider.force_flush``).
        concurrency: how many items run at once.
        baseline_run_id / baseline_variant: compare with this run, or with the newest finished run of
            this variant over the same dataset version.
        margins: non-inferiority margins, keys ``pass_rate``, ``score``, ``cost_usd``, ``latency_ms``.
        held_out: ``{"count": n, "seed": s}`` runs only that draw of the ``held_out`` split.
        tracer: an OpenTelemetry tracer; each item runs under a span named ``experiment.item``.
        base_path: ``/v1`` for the direct API, ``/v1/lens`` or ``/v1/looptrace`` behind an edge.

    Raises:
        ExperimentError: a refusal of the runner (bad options, unknown dataset, evaluator or baseline).
        LoopTraceError: a refusal of the engine, e.g. ``409 DATASET_VERSION_CONFLICT`` before any task runs.
        LoopTraceTransportError: a network failure.
    """
    variant_name = _validate(variant, concurrency, batch_size, evaluators, flush)
    if baseline_run_id is not None and baseline_variant is not None:
        raise ExperimentError("INVALID_OPTIONS", "give baseline_run_id or baseline_variant, not both")
    unknown = set(margins or {}) - set(_MARGIN_PARAMS)
    if unknown:
        raise ExperimentError("INVALID_OPTIONS", f"unknown margins: {sorted(unknown)}")

    api = _Api(
        base_url, api_key, base_path, timeout, transport if transport is not None else urllib_transport
    )
    detail = _dataset_by_name(api, dataset)
    version = dataset_version if dataset_version is not None else cast("int", detail["version"])
    evaluator_ids = _evaluator_ids(api, evaluators)
    baseline = _baseline_run_id(api, baseline_run_id, baseline_variant, detail, version)

    create: dict[str, Any] = {
        "datasetId": detail["id"],
        "name": name or variant_name,
        "mode": "external",
        "variant": {"name": variant_name},
        "datasetVersion": version,
    }
    if held_out is not None:
        create["heldOut"] = dict(held_out)
    run = api.call("POST", "/v1/experiment-runs", create)
    run_id = cast("str", run["id"])
    drawn = set((run.get("heldOut") or {}).get("itemTraceIds", [])) if run.get("heldOut") else None
    items = [_to_item(raw) for raw in detail.get("items", []) if drawn is None or raw["traceId"] in drawn]

    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        runs = list(pool.map(lambda it: _run_item(it, task, metrics, tracer, run_id, variant_name), items))
    # The item traces are stored before anything reads them: the evaluators below, or the caller.
    if flush is not None:
        flush()
    if evaluator_ids:
        _score_with_evaluators(api, runs, evaluator_ids)
    for r in runs:
        _settle(r.outcome)

    for start in range(0, len(runs), batch_size):
        batch = [_to_result(r) for r in runs[start : start + batch_size]]
        api.call("POST", f"/v1/experiment-runs/{_quote(run_id)}/items", {"items": batch})
    finished = cast("dict[str, Any]", api.call("POST", f"/v1/experiment-runs/{_quote(run_id)}/finish"))

    comparison: dict[str, Any] | None = None
    if baseline is not None:
        query: dict[str, Any] = {"baseline": baseline, "candidate": run_id}
        query.update({_MARGIN_PARAMS[k]: v for k, v in (margins or {}).items()})
        comparison = cast(
            "dict[str, Any]", api.call("GET", "/v1/experiment-runs/paired-comparison", query=query)
        )
    return ExperimentResult(run=finished, items=[r.outcome for r in runs], comparison=comparison)
