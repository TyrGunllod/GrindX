"""Garante que o .env único da raiz é encontrado a partir de config.py."""

from app.core.config import _ENV_ROOT, Settings


def test_env_root_resolves_to_monorepo():
    assert (_ENV_ROOT / "compose.yaml").is_file()
    assert (_ENV_ROOT / "packages").is_dir()


def test_env_file_order_puts_root_last():
    assert Settings.model_config["env_file"][-1] == _ENV_ROOT / ".env"
