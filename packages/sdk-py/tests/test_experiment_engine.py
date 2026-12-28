"""#79: an experiment run from Python against a real engine (Postgres behind the HTTP API).

Written with ``unittest`` so it runs without pytest: the TypeScript integration suite
(``test/sdk-py-experiment.integration.test.ts``) starts the engine on a socket and runs this module
with ``python3 -m unittest``. It skips unless ``LOOPTRACE_E2E_URL`` and ``LOOPTRACE_E2E_KEY`` name
an engine, like ``test_e2e_engine``.
"""

from __future__ import annotations

import json
import os
import unittest
import urllib.request
import uuid
from typing import Any, cast

from looptrace import ExperimentItem, Metric, TaskResult, run_experiment

E2E_URL = os.environ.get("LOOPTRACE_E2E_URL", "")
E2E_KEY = os.environ.get("LOOPTRACE_E2E_KEY", "")


def _call(method: str, path: str, body: Any = None) -> Any:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    request = urllib.request.Request(
        f"{E2E_URL}{path}",
        data=data,
        method=method,
        headers={"authorization": f"Bearer {E2E_KEY}", "content-type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=30) as resp:
        return json.loads(resp.read())


def _three_item_dataset() -> tuple[str, int]:
    name = f"py-arith-{uuid.uuid4().hex[:8]}"
    created = _call("POST", "/v1/datasets", {"name": name})
    version = cast("int", created["version"])
    for index, answer in enumerate(["4", "6", "8"]):
        detail = _call(
            "POST",
            f"/v1/datasets/{created['id']}/items",
            {"input": f"{index + 2} + {index + 2}", "expected": answer, "metadata": {"index": index}},
        )
        version = cast("int", detail["version"])
    return name, version


def _add(item: ExperimentItem) -> TaskResult:
    left, right = (int(part) for part in (item.input or "0 + 0").split(" + "))
    return TaskResult(output=str(left + right), cost_usd=0.01, model="calc-1")


EXACT = Metric("exact", lambda item, output: 1.0 if output == str(item.expected) else 0.0)


@unittest.skipUnless(
    E2E_URL and E2E_KEY, "set LOOPTRACE_E2E_URL + LOOPTRACE_E2E_KEY to run against an engine"
)
class ExperimentAgainstEngine(unittest.TestCase):
    def test_three_items_are_stored_and_compared_with_the_baseline_variant(self) -> None:
        name, version = _three_item_dataset()
        common: dict[str, Any] = {"base_url": E2E_URL, "api_key": E2E_KEY, "dataset": name}
        baseline = run_experiment(
            **common, dataset_version=version, variant="baseline", task=_add, metrics=[EXACT]
        )
        self.assertEqual(baseline.run["status"], "completed")
        self.assertIsNone(baseline.comparison)

        candidate = run_experiment(
            **common,
            dataset_version=version,
            variant="candidate",
            task=_add,
            metrics=[EXACT],
            concurrency=2,
            baseline_variant="baseline",
            margins={"pass_rate": 0.05},
        )

        stored = _call("GET", f"/v1/experiment-runs/{candidate.run['id']}")
        self.assertEqual(len(stored["items"]), 3)
        for item in stored["items"]:
            self.assertIs(item["passed"], True)
            self.assertEqual(item["score"], 1)
            self.assertEqual(item["costUsd"], 0.01)
            self.assertEqual(item["model"], "calc-1")
        self.assertEqual(stored["status"], "completed")
        self.assertEqual(stored["datasetVersion"], version)

        comparison = candidate.comparison
        assert comparison is not None
        self.assertEqual(comparison["baselineRunId"], baseline.run["id"])
        self.assertEqual(comparison["candidateRunId"], candidate.run["id"])
        self.assertEqual(comparison["n"], 3)
        self.assertEqual(comparison["metrics"]["passRate"]["difference"], 0)
        self.assertEqual(comparison["metrics"]["passRate"]["margin"], 0.05)
        self.assertIsNotNone(comparison["metrics"]["passRate"]["verdict"])

    def test_an_item_whose_task_raises_is_stored_failed_with_the_message(self) -> None:
        name, _ = _three_item_dataset()

        def flaky(item: ExperimentItem) -> str:
            if (item.metadata or {}).get("index") == 1:
                raise RuntimeError("model refused the prompt")
            return str(item.expected)

        result = run_experiment(
            base_url=E2E_URL, api_key=E2E_KEY, dataset=name, variant="flaky", task=flaky, metrics=[EXACT]
        )

        stored = _call("GET", f"/v1/experiment-runs/{result.run['id']}")
        self.assertEqual(len(stored["items"]), 3)
        failed = [item for item in stored["items"] if "error" in item]
        self.assertEqual(len(failed), 1)
        self.assertEqual(failed[0]["error"], "model refused the prompt")
        self.assertIs(failed[0]["passed"], False)
        self.assertEqual(stored["status"], "partial")


if __name__ == "__main__":
    unittest.main()
