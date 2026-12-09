"""The names users install and import follow the product name (decided 2026-12-09).

The Python SDK was declared as ``looptrace-sdk`` and never published; the main SDK of a product
takes the bare product name, and every other public package is ``looptrace-<role>``. Public npm
packages of this repository follow the same rule; private ones are not installed by anyone.
"""

import importlib
import json
import re
import tomllib
from pathlib import Path

SDK_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = SDK_ROOT.parents[1]
PUBLIC_NAME = re.compile(r"^looptrace(-[a-z0-9]+)*$")


def test_the_python_sdk_is_distributed_as_looptrace() -> None:
    project = tomllib.loads((SDK_ROOT / "pyproject.toml").read_text())["project"]
    assert project["name"] == "looptrace"


def test_the_python_sdk_is_imported_as_looptrace() -> None:
    packages = sorted(p.name for p in (SDK_ROOT / "src").iterdir() if (p / "__init__.py").is_file())
    assert packages == ["looptrace"]
    package_data = tomllib.loads((SDK_ROOT / "pyproject.toml").read_text())["tool"]["setuptools"][
        "package-data"
    ]
    assert list(package_data) == ["looptrace"]
    assert callable(importlib.import_module("looptrace").record_run)


def test_public_npm_packages_follow_the_product_name() -> None:
    manifests = [REPO_ROOT / "package.json", *sorted((REPO_ROOT / "packages").glob("*/package.json"))]
    assert len(manifests) > 1
    for manifest in manifests:
        package = json.loads(manifest.read_text())
        if package.get("private"):
            continue
        assert PUBLIC_NAME.match(package["name"]), f"{manifest}: {package['name']}"
