import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch

from asset_bootstrap import (
    BootstrapError,
    load_manifest,
    main as bootstrap_main,
    materialize,
    mirror_endpoint,
    resolve_download_url,
    validate_url,
)
from model_app_launcher import parse_command


class AssetBootstrapTest(unittest.TestCase):
    def test_work_fisher_manifest_is_fixed_and_complete(self) -> None:
        manifest_path = Path(__file__).parents[1] / "weight-manifest.json"
        artifacts = load_manifest(manifest_path)
        self.assertEqual(
            {artifact["name"] for artifact in artifacts},
            {
                "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
                "minimax_h3_video_vae_fp16.safetensors",
                "minimax_h3_audio_vae_fp32.safetensors",
                "minimax_h3_fl2va_int8_convrot.safetensors",
                "minimax_h3_turbo_4step_comfyui.safetensors",
            },
        )
        source = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertTrue(all("/resolve/" in artifact["url"] for artifact in source["artifacts"]))
        self.assertTrue(all("/resolve/main/" not in artifact["url"] for artifact in source["artifacts"]))

    def test_disabled_download_fails_closed_for_a_missing_weight(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            artifact = {
                "name": "required.safetensors",
                "url": "https://huggingface.co/example/resolve/revision/required.safetensors",
                "sha256": "0" * 64,
                "size_bytes": 1,
                "target": "diffusion_models/required.safetensors",
            }
            with self.assertRaisesRegex(BootstrapError, "weight_missing_or_hash_mismatch"):
                materialize(Path(directory), [artifact], False, set(), 0)

    def test_hugging_face_signed_redirect_hosts_are_explicitly_scoped(self) -> None:
        hosts = {"huggingface.co", "cdn.hf.co", "xethub.hf.co"}
        validate_url("https://us.aws.cdn.hf.co/object", hosts)
        validate_url("https://cas-bridge.xethub.hf.co/object", hosts)
        with self.assertRaisesRegex(BootstrapError, "weight_url_host_not_allowed"):
            validate_url("https://cdn.example.com/object", hosts)

    def test_hugging_face_source_url_is_rewritten_to_configured_mirror(self) -> None:
        source = "https://huggingface.co/org/repo/resolve/fixed-revision/model.safetensors?download=true"
        self.assertEqual(
            resolve_download_url(source, "https://hf-mirror.com"),
            "https://hf-mirror.com/org/repo/resolve/fixed-revision/model.safetensors?download=true",
        )

    def test_non_hugging_face_source_url_is_not_rewritten(self) -> None:
        source = "https://artifacts.example.com/models/model.safetensors"
        self.assertEqual(resolve_download_url(source, "https://hf-mirror.com"), source)

    def test_mirror_endpoint_must_be_an_allowed_https_origin(self) -> None:
        hosts = {"hf-mirror.com"}
        invalid_endpoints = (
            "http://hf-mirror.com",
            "https://user:secret@hf-mirror.com",
            "https://hf-mirror.com/path",
            "https://hf-mirror.com?token=secret",
            "https://unapproved.example.com",
        )
        for endpoint in invalid_endpoints:
            with self.subTest(endpoint=endpoint):
                with patch.dict(os.environ, {"H3_WEIGHT_MIRROR_ENDPOINT": endpoint}, clear=False):
                    with self.assertRaisesRegex(BootstrapError, "invalid_weight_mirror_endpoint"):
                        mirror_endpoint(hosts)

    def test_mirror_endpoint_accepts_allowed_https_origin(self) -> None:
        with patch.dict(os.environ, {"H3_WEIGHT_MIRROR_ENDPOINT": "https://hf-mirror.com/"}, clear=False):
            self.assertEqual(mirror_endpoint({"hf-mirror.com"}), "https://hf-mirror.com")

    def test_model_app_command_is_parsed_by_its_own_stage(self) -> None:
        self.assertEqual(parse_command('["python3", "/opt/astra/h3/server.py"]'), ["python3", "/opt/astra/h3/server.py"])
        for raw, expected in (
            ("", "missing_required_environment:H3_MODEL_APP_COMMAND_JSON"),
            ("{\"command\": []}", "model_app_command_must_be_non_empty_string_array"),
            ("[\"python3\", 1]", "model_app_command_must_be_non_empty_string_array"),
        ):
            with self.subTest(raw=raw):
                with self.assertRaisesRegex(ValueError, expected):
                    parse_command(raw)

    def test_weight_bootstrap_finishes_without_starting_model_app(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            manifest_path = root / "weights.json"
            manifest_path.write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "artifacts": [
                            {
                                "name": "required.safetensors",
                                "url": "https://huggingface.co/example/resolve/revision/required.safetensors",
                                "sha256": "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
                                "size_bytes": 1,
                                "target": "diffusion_models/required.safetensors",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            target = root / "diffusion_models/required.safetensors"
            target.parent.mkdir(parents=True)
            target.write_bytes(b"x")
            with patch.dict(
                os.environ,
                {
                    "H3_WEIGHT_MANIFEST": str(manifest_path),
                    "H3_WEIGHT_ROOT": str(root),
                    "H3_RUNTIME_WEIGHT_DOWNLOAD_ENABLED": "false",
                },
                clear=False,
            ):
                os.environ.pop("H3_MODEL_APP_COMMAND_JSON", None)
                self.assertEqual(bootstrap_main(), 0)

    def test_materialize_logs_progress_without_logging_the_source_url(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            artifact = {
                "name": "required.safetensors",
                "url": "https://weights.example.com/model/resolve/fixed/model.safetensors?token=do-not-log",
                "sha256": "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
                "size_bytes": 1,
                "target": "diffusion_models/required.safetensors",
            }

            class FakeResponse:
                status = 200
                headers = {"Content-Length": "1"}

                def __init__(self) -> None:
                    self.reads = 0

                def read(self, _size: int) -> bytes:
                    self.reads += 1
                    return b"x" if self.reads == 1 else b""

                def close(self) -> None:
                    return None

            class FakeOpener:
                def open(self, _request: object, timeout: int) -> FakeResponse:
                    self.timeout = timeout
                    return FakeResponse()

            stdout = StringIO()
            stderr = StringIO()
            with patch("asset_bootstrap.build_opener", return_value=FakeOpener()):
                with redirect_stdout(stdout), redirect_stderr(stderr):
                    materialize(Path(directory), [artifact], True, {"weights.example.com"}, 0)

            output = stdout.getvalue() + stderr.getvalue()
            self.assertNotIn("token=do-not-log", output)
            self.assertNotIn("https://", output)
            events = [json.loads(line)["event"] for line in stdout.getvalue().splitlines()]
            self.assertEqual(
                events,
                [
                    "weight_check_started",
                    "weight_download_started",
                    "weight_download_progress",
                    "weight_verification_started",
                    "weight_verified",
                    "weight_materialized",
                ],
            )

    def test_probe_mode_requires_downloads_to_be_enabled(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            manifest_path = root / "weights.json"
            manifest_path.write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "artifacts": [
                            {
                                "name": "required.safetensors",
                                "url": "https://huggingface.co/example/resolve/revision/required.safetensors",
                                "sha256": "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
                                "size_bytes": 1,
                                "target": "diffusion_models/required.safetensors",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            with patch.dict(
                os.environ,
                {
                    "H3_WEIGHT_MANIFEST": str(manifest_path),
                    "H3_WEIGHT_ROOT": str(root / "weights"),
                    "H3_RUNTIME_WEIGHT_DOWNLOAD_ENABLED": "false",
                    "H3_WEIGHT_DOWNLOAD_PROBE_ONLY": "true",
                },
                clear=False,
            ):
                self.assertEqual(bootstrap_main(), 78)

    def test_probe_forces_a_redownload_of_an_already_verified_file(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            artifact = {
                "name": "required.safetensors",
                "url": "https://weights.example.com/model.safetensors",
                "sha256": "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
                "size_bytes": 1,
                "target": "required.safetensors",
            }
            target = root / artifact["target"]
            target.write_bytes(b"x")

            class FakeResponse:
                status = 200
                headers = {"Content-Length": "1"}

                def __init__(self) -> None:
                    self.reads = 0

                def read(self, _size: int) -> bytes:
                    self.reads += 1
                    return b"x" if self.reads == 1 else b""

                def close(self) -> None:
                    return None

            class FakeOpener:
                def open(self, _request: object, timeout: int) -> FakeResponse:
                    self.timeout = timeout
                    return FakeResponse()

            stdout = StringIO()
            with patch("asset_bootstrap.build_opener", return_value=FakeOpener()):
                with redirect_stdout(stdout):
                    materialize(root, [artifact], True, {"weights.example.com"}, 0, force_download=True)

            events = [json.loads(line)["event"] for line in stdout.getvalue().splitlines()]
            self.assertIn("weight_probe_forced_redownload", events)
            self.assertIn("weight_probe_replacing_verified", events)
            self.assertNotIn("weight_already_verified", events)


if __name__ == "__main__":
    unittest.main()
