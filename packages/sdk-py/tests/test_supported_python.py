"""The Python versions the SDK declares, tests in CI, and type checks against agree (#4).

The CI matrix listed 3.9 after the runner image stopped shipping it, so the workflow failed
before any test ran. The floor of ``requires-python`` is now the oldest version Python still
supports (3.11, until October 2027), and it has to be the lowest leg of the matrix and the
target of ruff and mypy, so what the package promises is what CI installs and checks.
"""

from __future__ import annotations

import re
import tomllib
from pathlib import Path

PACKAGE = Path(__file__).resolve().parents[1]
WORKFLOW = PACKAGE.parents[1] / ".github" / "workflows" / "sdk-py.yml"

def _version(text: str) -> tuple[int, int]:
    major, minor = text.split(".")[:2]
    return int(major), int(minor)


def _project() -> dict[str, object]:
    with (PACKAGE / "pyproject.toml").open("rb") as f:
        return tomllib.load(f)


def _floor() -> tuple[int, int]:
    requires = str(_project()["project"]["requires-python"])  # type: ignore[index]
    match = re.fullmatch(r">=\s*(\d+\.\d+)", requires)
    assert match, f"requires-python {requires!r} is not a plain lower bound"
    return _version(match.group(1))


def _matrix() -> list[tuple[int, int]]:
    match = re.search(r"python-version:\s*\[([^\]]*)\]", WORKFLOW.read_text())
    assert match, f"{WORKFLOW} has no python-version matrix"
    return sorted(_version(v.strip().strip("\"'")) for v in match.group(1).split(","))


def test_ci_installs_the_oldest_version_the_package_accepts() -> None:
    assert _matrix()[0] == _floor()


def test_linters_target_the_floor() -> None:
    tools = _project()["tool"]
    floor = _floor()
    assert tools["ruff"]["target-version"] == f"py{floor[0]}{floor[1]}"  # type: ignore[index]
    assert tools["mypy"]["python_version"] == f"{floor[0]}.{floor[1]}"  # type: ignore[index]
