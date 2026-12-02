#!/usr/bin/env python3
"""Compact view of what's on the emulator screen, for agents driving the app (see ../SKILL.md).

Agents check the screen after nearly every action, so this wraps `android layout` from Google's Android CLI to print one short line per element instead of a few KB of JSON per screen, and adds --wait-for to wait until an expected element appears. System windows are dropped as noise, and because the status bar's content descriptions include notification text. Other windows, including other apps', are printed as-is; SKILL.md covers what reaches Claude.
"""

import argparse
import itertools
import json
import os
import re
import subprocess
import sys
import tempfile
import time

HIDDEN_WINDOW_TYPES = {"SYSTEM", "INPUT_METHOD"}
INTERACTION_TAGS = {
    "CLICKABLE": "tap",
    "LONG_CLICKABLE": "long",
    "EDITABLE": "edit",
    "SCROLLABLE": "scroll",
    "CHECKABLE": "check",
}
STATE_TAGS = ("checked", "selected", "focused")
EMPTY_RETRIES = 3


class FetchError(Exception):
    pass


def is_icon_glyph(s):
    # Icon fonts (MaterialIcons etc.) render from Unicode private-use code points.
    return all(0xE000 <= ord(c) <= 0xF8FF or ord(c) >= 0xF0000 for c in s)


def visible_windows(windows):
    return (window for window in windows if window.get("type") not in HIDDEN_WINDOW_TYPES)


def labels(node):
    found = []
    for key, selector in (("text", "text"), ("content-desc", "desc")):
        value = node.get(key, "").strip()
        if value and not is_icon_glyph(value):
            found.append((selector, value))
    return found


def selectors(node):
    # Keyed by the `android input` selector field that matches each value.
    test_id = node.get("resource-id", "").strip()
    return ([("id", test_id)] if test_id else []) + labels(node)


def tags(node):
    found = [INTERACTION_TAGS[i] for i in node.get("interactions", []) if i in INTERACTION_TAGS]
    found.extend(state for state in STATE_TAGS if node.get(state))
    return found


def format_node(node):
    found = selectors(node)
    node_tags = tags(node)
    if not (found or node_tags):
        return None
    # Unquoted because `android input` treats quotes as part of the value; newlines are escaped to keep one line per element.
    parts = [node.get("center", "?").strip("[]")]
    parts.extend(key + "=" + value.replace("\n", "\\n") for key, value in found)
    if all(key == "id" for key, _ in found):
        parts.append("(no label)")
    if node_tags:
        parts.append(f"[{','.join(node_tags)}]")
    return "  ".join(parts)


def render(windows):
    lines = []
    has_elements = False
    for window in visible_windows(windows):
        focus = ", focused" if window.get("focused") else ""
        lines.append(f"== window {window.get('window-title', '')!r} ({window.get('type')}{focus})")
        for node in window.get("content", []):
            line = format_node(node)
            if line:
                lines.append("  " + line)
                has_elements = True
    if any(window.get("type") == "INPUT_METHOD" for window in windows):
        lines.append("== keyboard is open (covers the bottom of the screen)")
    return lines, has_elements


def has_match(windows, is_match):
    return any(
        is_match(value)
        for window in visible_windows(windows)
        for node in window.get("content", [])
        for _, value in selectors(node)
    )


def make_matcher(pattern):
    # Same /regex/ and /regex/i convention as `android input` selectors. Plain values must match exactly so "Sites" doesn't match "Search sites".
    regex_parts = re.fullmatch(r"/(.+)/(i?)", pattern, re.DOTALL)
    if regex_parts:
        regex = re.compile(regex_parts[1], re.IGNORECASE if regex_parts[2] else 0)
        return lambda value: regex.search(value) is not None
    return lambda value: value == pattern


def fetch_layout(device, no_idle, timeout):
    fd, path = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    cmd = ["android", "layout", "--no-metrics", "--flat", "-o", path]
    if device:
        cmd.append(f"--device={device}")
    if no_idle:
        cmd.append("--no-idle")
    try:
        try:
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            raise FetchError(f"android layout didn't respond within {timeout:.0f}s")
        if result.returncode != 0:
            raise FetchError(f"android layout failed:\n{result.stdout}{result.stderr}".rstrip())
        try:
            with open(path) as f:
                return json.load(f)
        except json.JSONDecodeError as e:
            raise FetchError(f"android layout wrote unreadable JSON ({e})")
    finally:
        os.remove(path)


def is_ready(windows, is_match):
    if is_match:
        return has_match(windows, is_match)
    # Mid-navigation, the app window can briefly be missing or empty.
    return render(windows)[1]


def poll(args, is_match):
    """Fetches until the screen is ready, retrying failures and empty screens; returns the last windows fetched (None if every fetch failed) and the last error."""
    deadline = time.monotonic() + args.timeout
    windows, error = None, None
    for attempt in itertools.count(1):
        try:
            # Transient failures like "Could not obtain idle state" shouldn't end a --wait-for early.
            windows = fetch_layout(args.device, args.no_idle, timeout=max(deadline - time.monotonic(), 1))
            error = None
        except FetchError as e:
            error = str(e)
        if error is None and is_ready(windows, is_match):
            break
        if time.monotonic() >= deadline or (not is_match and attempt >= EMPTY_RETRIES):
            break
        time.sleep(1)
    return windows, error


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--device", metavar="SERIAL", help="device serial, as `adb devices` lists it")
    parser.add_argument("--no-idle", action="store_true", help="don't wait for the UI to go idle (for screens that animate continuously)")
    parser.add_argument("--wait-for", metavar="VALUE", help="poll until an element's id, text, or accessibility label equals VALUE (or matches /regex/ or /regex/i), then print the list; exits 1 if it doesn't appear")
    parser.add_argument("--timeout", type=float, default=60, metavar="SECONDS", help="give up after this long, including a hung `android layout` (default 60)")
    args = parser.parse_args()
    is_match = None
    if args.wait_for:
        try:
            is_match = make_matcher(args.wait_for)
        except re.error as e:
            parser.error(f"--wait-for has an invalid regex: {e}")
    return args, is_match


def main():
    args, is_match = parse_args()
    windows, error = poll(args, is_match)
    if windows is None:
        sys.exit(error)

    lines, has_elements = render(windows)
    print("\n".join(lines))
    if error:
        print(f"== the latest fetch failed, so the list above may be stale: {error}")
    if is_match and not has_match(windows, is_match):
        print(f"== {args.wait_for!r} didn't appear within {args.timeout:g}s; the list above is the last screen seen.")
        sys.exit(1)
    if not has_elements:
        print(f"== no app elements after {EMPTY_RETRIES} tries; the app may be loading, crashed, or in the background. Take a screenshot.")
        sys.exit(1)


if __name__ == "__main__":
    main()
