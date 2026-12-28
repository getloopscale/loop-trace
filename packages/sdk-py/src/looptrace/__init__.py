"""LoopTrace Python SDK — record a Claude Code / ``loopzero-sdk`` run to LoopTrace.

Public surface:

- :func:`record_run` — the single entrypoint (serialize a batch + POST to ``/v1/runs``).
- :class:`RecordRunResult` — the parsed ``partialSuccess`` outcome.
- The typed error hierarchy: :class:`LoopTraceError`, :class:`LoopTraceTransportError`,
  :class:`LoopTraceSerializationError` (all under :class:`LoopTraceBaseError`).
- :data:`SDKMessage` / :class:`RunResult` — the (documentation-only) type mirror.
- :func:`run_experiment`: run a task over a dataset as an external experiment run and get the
  paired comparison with a baseline (#79), with :class:`Metric`, :class:`TaskResult` and
  :class:`ExperimentResult`.
"""

from __future__ import annotations

from .client import RecordRunResult, Response, Transport, record_run
from .errors import (
    LoopTraceBaseError,
    LoopTraceError,
    LoopTraceSerializationError,
    LoopTraceTransportError,
)
from .experiment import (
    DEFAULT_PASS_THRESHOLD,
    EXPERIMENT_ITEM_ATTRIBUTE,
    EXPERIMENT_RUN_ATTRIBUTE,
    EXPERIMENT_VARIANT_ATTRIBUTE,
    ExperimentError,
    ExperimentItem,
    ExperimentResult,
    ItemOutcome,
    ItemScore,
    Metric,
    MetricScore,
    TaskResult,
    run_experiment,
)
from .messages import RunResult, SDKMessage

__all__ = [
    "DEFAULT_PASS_THRESHOLD",
    "EXPERIMENT_ITEM_ATTRIBUTE",
    "EXPERIMENT_RUN_ATTRIBUTE",
    "EXPERIMENT_VARIANT_ATTRIBUTE",
    "ExperimentError",
    "ExperimentItem",
    "ExperimentResult",
    "ItemOutcome",
    "ItemScore",
    "LoopTraceBaseError",
    "LoopTraceError",
    "LoopTraceSerializationError",
    "LoopTraceTransportError",
    "Metric",
    "MetricScore",
    "RecordRunResult",
    "Response",
    "RunResult",
    "SDKMessage",
    "TaskResult",
    "Transport",
    "record_run",
    "run_experiment",
]

__version__ = "0.1.0"
