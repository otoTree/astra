#!/usr/bin/env python3
"""Exec the Model App command after the worker runtime has prepared assets."""

from __future__ import annotations

import json
import os
import sys


def parse_command(raw_command: str) -> list[str]:
    if not raw_command.strip():
        raise ValueError("missing_required_environment:H3_MODEL_APP_COMMAND_JSON")
    try:
        command = json.loads(raw_command)
    except json.JSONDecodeError as error:
        raise ValueError("invalid_model_app_command_json") from error
    if not isinstance(command, list) or not command or not all(isinstance(item, str) and item for item in command):
        raise ValueError("model_app_command_must_be_non_empty_string_array")
    return command


def main() -> int:
    try:
        command = parse_command(os.environ.get("H3_MODEL_APP_COMMAND_JSON", ""))
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 78
    try:
        os.execvp(command[0], command)
    except OSError:
        print("model_app_exec_failed", file=sys.stderr)
        return 126
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
