#!/usr/bin/env python3
"""Validate and optionally materialize a fixed H3 weight manifest, then exit."""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse, urlunparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

try:
    import fcntl
except ImportError:  # pragma: no cover - production image is Linux; keep import errors explicit below.
    fcntl = None


CHUNK_SIZE = 8 * 1024 * 1024
MAX_REDIRECTS = 3
PROGRESS_LOG_INTERVAL_BYTES = 256 * 1024 * 1024


class NoRedirectHandler(HTTPRedirectHandler):
    def redirect_request(self, request: Request, response: Any, code: int, msg: str, headers: Any, new_url: str) -> None:
        return None


class BootstrapError(RuntimeError):
    pass


def log_event(event: str, *, error: bool = False, **fields: Any) -> None:
    """Emit structured runtime logs without exposing source URLs or credentials."""
    payload = {"component": "h3-runtime-bootstrap", "event": event, **fields}
    print(
        json.dumps(payload, ensure_ascii=True, separators=(",", ":")),
        file=sys.stderr if error else sys.stdout,
        flush=True,
    )


def source_host(url: str) -> str:
    parsed = urlparse(url)
    return parsed.hostname.lower() if parsed.hostname else "unknown"


def required_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise BootstrapError(f"missing_required_environment:{name}")
    return value


def parse_bool(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    if raw.lower() not in {"true", "false"}:
        raise BootstrapError(f"invalid_boolean_environment:{name}")
    return raw.lower() == "true"


def bounded_int(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.environ.get(name)
    if raw is None:
        return default
    try:
        value = int(raw)
    except ValueError as error:
        raise BootstrapError(f"invalid_integer_environment:{name}") from error
    if value < minimum or value > maximum:
        raise BootstrapError(f"out_of_range_environment:{name}")
    return value


@contextmanager
def materialize_lock(root: Path):
    if fcntl is None:
        raise BootstrapError("file_lock_unavailable")
    lock_path = root / ".weight-manifest.lock"
    with lock_path.open("a+", encoding="ascii") as stream:
        fcntl.flock(stream.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


def load_manifest(path: Path) -> list[dict[str, Any]]:
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise BootstrapError(f"invalid_weight_manifest:{path}") from error
    if not isinstance(document, dict) or document.get("schema_version") != 1:
        raise BootstrapError("unsupported_weight_manifest_schema")
    artifacts = document.get("artifacts")
    if not isinstance(artifacts, list) or not artifacts:
        raise BootstrapError("weight_manifest_has_no_artifacts")
    seen_targets: set[str] = set()
    validated: list[dict[str, Any]] = []
    for artifact in artifacts:
        if not isinstance(artifact, dict):
            raise BootstrapError("weight_manifest_artifact_is_not_object")
        name = artifact.get("name")
        url = artifact.get("url")
        sha256 = artifact.get("sha256")
        size_bytes = artifact.get("size_bytes")
        target = artifact.get("target")
        if (
            not isinstance(name, str)
            or not name
            or not isinstance(url, str)
            or not isinstance(sha256, str)
            or len(sha256) != 64
            or any(character not in "0123456789abcdef" for character in sha256)
            or not isinstance(size_bytes, int)
            or size_bytes <= 0
            or not isinstance(target, str)
            or not target
        ):
            raise BootstrapError(f"invalid_weight_manifest_artifact:{name}")
        parsed_url = urlparse(url)
        if parsed_url.scheme != "https" or not parsed_url.hostname:
            raise BootstrapError(f"weight_url_must_be_https:{name}")
        target_path = Path(target)
        if target_path.is_absolute() or ".." in target_path.parts:
            raise BootstrapError(f"weight_target_escapes_root:{name}")
        target_key = target_path.as_posix()
        if target_key in seen_targets:
            raise BootstrapError(f"duplicate_weight_target:{target_key}")
        seen_targets.add(target_key)
        validated.append({"name": name, "url": url, "sha256": sha256, "size_bytes": size_bytes, "target": target_key})
    return validated


def allowed_hosts() -> set[str]:
    raw = os.environ.get("H3_WEIGHT_ALLOWED_HOSTS", "").strip()
    if not raw:
        raise BootstrapError("missing_required_environment:H3_WEIGHT_ALLOWED_HOSTS")
    hosts = {host.strip().lower() for host in raw.split(",") if host.strip()}
    if not hosts:
        raise BootstrapError("empty_weight_host_allowlist")
    return hosts


def validate_url(url: str, hosts: set[str]) -> None:
    parsed = urlparse(url)
    hostname = parsed.hostname.lower() if parsed.hostname else ""
    redirect_host_allowed = any(hostname.endswith(f".{allowed}") for allowed in hosts if allowed.endswith(".hf.co"))
    if parsed.scheme != "https" or not hostname or (hostname not in hosts and not redirect_host_allowed):
        raise BootstrapError("weight_url_host_not_allowed")


def mirror_endpoint(hosts: set[str]) -> str | None:
    raw = os.environ.get("H3_WEIGHT_MIRROR_ENDPOINT", "").strip()
    if not raw:
        return None
    parsed = urlparse(raw)
    hostname = parsed.hostname.lower() if parsed.hostname else ""
    if (
        parsed.scheme != "https"
        or not hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or parsed.path not in {"", "/"}
        or hostname not in hosts
    ):
        raise BootstrapError("invalid_weight_mirror_endpoint")
    port = f":{parsed.port}" if parsed.port is not None else ""
    return f"https://{hostname}{port}"


def resolve_download_url(url: str, endpoint: str | None) -> str:
    if endpoint is None:
        return url
    source = urlparse(url)
    if source.hostname != "huggingface.co":
        return url
    mirror = urlparse(endpoint)
    return urlunparse((mirror.scheme, mirror.netloc, source.path, source.params, source.query, source.fragment))


def digest_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as stream:
        while chunk := stream.read(CHUNK_SIZE):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def verified(path: Path, artifact: dict[str, Any]) -> bool:
    if not path.is_file() or path.is_symlink():
        return False
    digest, size = digest_file(path)
    return size == artifact["size_bytes"] and digest == artifact["sha256"]


def download(
    url: str,
    destination: Path,
    expected_size: int,
    hosts: set[str],
    artifact_name: str | None = None,
    target: str | None = None,
    attempt: int | None = None,
) -> None:
    current_url = url
    opener = build_opener(NoRedirectHandler())
    for _ in range(MAX_REDIRECTS + 1):
        validate_url(current_url, hosts)
        request = Request(current_url, headers={"User-Agent": "astra-h3-runtime/1"})
        try:
            response = opener.open(request, timeout=120)
        except HTTPError as error:
            if error.code in {301, 302, 303, 307, 308}:
                redirected = error.headers.get("Location")
                error.close()
                if not redirected:
                    raise BootstrapError("weight_redirect_without_location") from error
                current_url = redirected
                continue
            raise BootstrapError("weight_download_failed") from error
        except (URLError, TimeoutError) as error:
            raise BootstrapError("weight_download_failed") from error
        if response.status in {301, 302, 303, 307, 308}:
            redirected = response.headers.get("Location")
            response.close()
            if not redirected:
                raise BootstrapError("weight_redirect_without_location")
            current_url = redirected
            continue
        if response.status != 200:
            response.close()
            raise BootstrapError(f"weight_download_status:{response.status}")
        content_length = response.headers.get("Content-Length")
        if content_length is not None:
            try:
                declared_size = int(content_length)
            except ValueError as error:
                response.close()
                raise BootstrapError("invalid_weight_content_length") from error
            if declared_size != expected_size:
                response.close()
                raise BootstrapError("weight_content_length_mismatch")
        written = 0
        next_progress_log = PROGRESS_LOG_INTERVAL_BYTES
        try:
            with destination.open("wb") as stream:
                while chunk := response.read(CHUNK_SIZE):
                    written += len(chunk)
                    if written > expected_size:
                        raise BootstrapError("weight_download_exceeds_manifest_size")
                    stream.write(chunk)
                    if written >= next_progress_log or written == expected_size:
                        if artifact_name is not None:
                            log_event(
                                "weight_download_progress",
                                weight_name=artifact_name,
                                target=target,
                                source_host=source_host(current_url),
                                bytes_downloaded=written,
                                expected_size_bytes=expected_size,
                                progress_percent=round((written / expected_size) * 100, 2),
                                attempt=attempt,
                            )
                        next_progress_log += PROGRESS_LOG_INTERVAL_BYTES
        finally:
            response.close()
        if written != expected_size:
            raise BootstrapError("weight_download_size_mismatch")
        return
    raise BootstrapError("weight_redirect_limit_exceeded")


def materialize(
    root: Path,
    artifacts: list[dict[str, Any]],
    enabled: bool,
    hosts: set[str],
    maximum_retries: int,
    endpoint: str | None = None,
    force_download: bool = False,
) -> None:
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    with materialize_lock(root):
        for index, artifact in enumerate(artifacts, start=1):
            target = root / artifact["target"]
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            log_event(
                "weight_check_started",
                weight_name=artifact["name"],
                target=artifact["target"],
                expected_size_bytes=artifact["size_bytes"],
                weight_index=index,
                weight_count=len(artifacts),
            )
            target_verified = verified(target, artifact)
            if target_verified and not force_download:
                log_event(
                    "weight_already_verified",
                    weight_name=artifact["name"],
                    target=artifact["target"],
                    size_bytes=artifact["size_bytes"],
                )
                continue
            if force_download and target_verified:
                log_event(
                    "weight_probe_forced_redownload",
                    weight_name=artifact["name"],
                    target=artifact["target"],
                    size_bytes=artifact["size_bytes"],
                )
            if target.exists():
                if target_verified:
                    log_event(
                        "weight_probe_replacing_verified",
                        weight_name=artifact["name"],
                        target=artifact["target"],
                    )
                else:
                    log_event(
                        "weight_existing_invalid",
                        weight_name=artifact["name"],
                        target=artifact["target"],
                    )
                target.unlink()
            if not enabled:
                log_event(
                    "weight_download_disabled",
                    error=True,
                    weight_name=artifact["name"],
                    target=artifact["target"],
                )
                raise BootstrapError(f"weight_missing_or_hash_mismatch:{artifact['name']}")
            partial = Path(f"{target}.partial.{os.getpid()}")
            try:
                last_error: BootstrapError | None = None
                for attempt in range(maximum_retries + 1):
                    resolved_url = resolve_download_url(artifact["url"], endpoint)
                    log_event(
                        "weight_download_started",
                        weight_name=artifact["name"],
                        target=artifact["target"],
                        source_host=source_host(resolved_url),
                        expected_size_bytes=artifact["size_bytes"],
                        attempt=attempt + 1,
                        max_attempts=maximum_retries + 1,
                    )
                    try:
                        download(
                            resolved_url,
                            partial,
                            artifact["size_bytes"],
                            hosts,
                            artifact["name"],
                            artifact["target"],
                            attempt + 1,
                        )
                        digest, size = digest_file(partial)
                        log_event(
                            "weight_verification_started",
                            weight_name=artifact["name"],
                            target=artifact["target"],
                            size_bytes=size,
                        )
                        if digest != artifact["sha256"] or size != artifact["size_bytes"]:
                            raise BootstrapError("weight_hash_mismatch")
                        last_error = None
                        log_event(
                            "weight_verified",
                            weight_name=artifact["name"],
                            target=artifact["target"],
                            size_bytes=size,
                            sha256=digest,
                            attempt=attempt + 1,
                        )
                        break
                    except BootstrapError as error:
                        last_error = error
                        partial.unlink(missing_ok=True)
                        log_event(
                            "weight_download_attempt_failed",
                            error=True,
                            weight_name=artifact["name"],
                            target=artifact["target"],
                            source_host=source_host(resolved_url),
                            attempt=attempt + 1,
                            max_attempts=maximum_retries + 1,
                            error_code=str(error),
                            will_retry=attempt < maximum_retries,
                        )
                        if attempt < maximum_retries:
                            time.sleep(min(30, 2**attempt))
                if last_error is not None:
                    raise last_error
                os.chmod(partial, 0o600)
                os.replace(partial, target)
                log_event(
                    "weight_materialized",
                    weight_name=artifact["name"],
                    target=artifact["target"],
                    size_bytes=artifact["size_bytes"],
                )
            finally:
                partial.unlink(missing_ok=True)


def main() -> int:
    try:
        manifest_path = Path(required_env("H3_WEIGHT_MANIFEST"))
        root = Path(required_env("H3_WEIGHT_ROOT"))
        enabled = parse_bool("H3_RUNTIME_WEIGHT_DOWNLOAD_ENABLED")
        probe_only = parse_bool("H3_WEIGHT_DOWNLOAD_PROBE_ONLY")
        if probe_only and not enabled:
            raise BootstrapError("weight_download_probe_requires_download_enabled")
        hosts = allowed_hosts() if enabled else set()
        endpoint = mirror_endpoint(hosts) if enabled else None
        maximum_retries = bounded_int("H3_WEIGHT_DOWNLOAD_MAX_RETRIES", 2, 0, 5)
        artifacts = load_manifest(manifest_path)
        log_event(
            "weight_bootstrap_started",
            probe_only=probe_only,
            download_enabled=enabled,
            artifact_count=len(artifacts),
            weight_root=str(root),
        )
        materialize(root, artifacts, enabled, hosts, maximum_retries, endpoint, force_download=probe_only)
        log_event(
            "weight_bootstrap_ready",
            status="ready",
            probe_only=probe_only,
            artifacts=len(artifacts),
        )
    except BootstrapError as error:
        log_event("weight_bootstrap_failed", error=True, status="failed", error_code=str(error))
        return 78
    except OSError:
        log_event("weight_bootstrap_failed", error=True, status="failed", error_code="weight_bootstrap_io_failed")
        return 126
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
