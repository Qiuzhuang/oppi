"""Harbor agents for oppy: Pi 1.2.0 (installed from the Harness Leaderboard's lockfile) plus extension/oppy.ts.

    OppyMixin  what oppy adds to any Harbor Pi agent: uploads the extension and loads it with --extension.
    Oppy       standalone: Harbor's Pi adapter + the lockfile install. `--agent-import-path oppy_harbor:Oppy`.

The leaderboard subclass (on top of hlb's HFPi) is in integrations/hlb/hf_oppy.py.
Everything else (models.json, the run command, trajectory and token accounting) is Harbor's Pi adapter, so
oppy's trials come out in the same format as pi's.
"""

from __future__ import annotations

import shlex
from pathlib import Path, PurePosixPath
from typing import Any, override

from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.agents.installed.pi import Pi
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "extension" / "oppy.ts"
LOCK = ROOT / "lock"
REMOTE_EXTENSION = PurePosixPath("/tmp/oppy/oppy.ts")
REMOTE_LOCK = "/tmp/oppy-lock"
# Settings the extension reads from the environment (defaults in extension/oppy.ts).
SETTINGS_ENV = ("OPPY_BASH_TIMEOUT", "OPPY_MAX_OUTPUT_CHARS", "OPPY_OUTPUT_DIR")


def extension_source() -> str:
    return EXTENSION.read_text()


class OppyMixin:
    """Put before a Harbor Pi class in the bases. Uploads extension/oppy.ts and adds `--extension` in
    front of the other CLI flags (so it stays before any `--` that ends them)."""

    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        await self.exec_as_root(environment, command=f"mkdir -p {REMOTE_EXTENSION.parent} && chmod 777 {REMOTE_EXTENSION.parent}")  # type: ignore[attr-defined]
        await self._upload_config_text(  # type: ignore[attr-defined]
            environment, content=extension_source(), remote_path=REMOTE_EXTENSION.as_posix(), filename="oppy.ts")
        await super().run(instruction, environment, context)  # type: ignore[misc]

    @override
    def build_cli_flags(self) -> str:
        rest = super().build_cli_flags()  # type: ignore[misc]
        return f"--extension {shlex.quote(REMOTE_EXTENSION.as_posix())} {rest}".strip()

    def oppy_env(self) -> dict[str, str]:
        """OPPY_* settings given in the agent env (Harbor `--ae`), passed to pi's process."""
        return {k: v for k in SETTINGS_ENV if (v := self._get_env(k))}  # type: ignore[attr-defined]

    async def exec_as_agent(self, environment: BaseEnvironment, command: str, env: dict[str, str] | None = None, **kwargs: Any) -> Any:
        if "pi --print" in command and (extra := self.oppy_env()):
            env = {**(env or {}), **extra}
        return await super().exec_as_agent(environment, command, env=env, **kwargs)  # type: ignore[misc]


class ModelLimitsMixin:
    """The model's limits on Pi's model entry, from the same agent env names the leaderboard's HFPi reads
    (HLB_CONTEXT_WINDOW, HLB_MAX_OUTPUT_TOKENS, HLB_INPUT_MODALITIES). Without them Pi assumes a 128,000-token
    window, 16,384-token replies and text-only input for a custom model."""

    def _build_custom_models_json(self, access: Any, model_id: str) -> dict[str, Any] | None:
        models_json = super()._build_custom_models_json(access, model_id)  # type: ignore[misc]
        for provider in (models_json or {}).get("providers", {}).values():
            for model in provider.get("models", []):
                model.setdefault("compat", {}).update({"supportsDeveloperRole": False})
                if window := self._get_env("HLB_CONTEXT_WINDOW"):  # type: ignore[attr-defined]
                    model["contextWindow"] = int(window)
                if max_out := self._get_env("HLB_MAX_OUTPUT_TOKENS"):  # type: ignore[attr-defined]
                    model["maxTokens"] = int(max_out)
                if modalities := self._get_env("HLB_INPUT_MODALITIES"):  # type: ignore[attr-defined]
                    model["input"] = modalities.split(",")
        return models_json


class Oppy(OppyMixin, ModelLimitsMixin, Pi):
    """oppy on Harbor's Pi adapter, with Pi installed from lock/ (the leaderboard's Pi lockfile) by npm ci."""

    @staticmethod
    @override
    def name() -> str:
        return "oppy"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        for name in ("package.json", "package-lock.json"):
            await self._upload_config_text(environment, content=(LOCK / name).read_text(), remote_path=f"{REMOTE_LOCK}/{name}", filename=name)
        await self.ensure_system_dependencies(environment, ("curl",))
        await self.exec_as_agent(environment, command=(
            f'set -euo pipefail; {nvm_node_install_snippet()} && mkdir -p "$HOME/.oppy-pi" && '
            f'cp {REMOTE_LOCK}/package.json {REMOTE_LOCK}/package-lock.json "$HOME/.oppy-pi/" && cd "$HOME/.oppy-pi" && '
            "npm ci --ignore-scripts --no-audit --no-fund && "
            'ln -sf "$HOME/.oppy-pi/node_modules/.bin/pi" "$(dirname "$(command -v node)")/pi" && pi --version'))


class PiLocked(ModelLimitsMixin, Pi):
    """Baseline for comparisons: plain Pi, installed from the same lockfile as Oppy (no extension)."""

    install = Oppy.install
