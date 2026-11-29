"""Shared cases and helpers for the property suites (corpus, collector, JSON guard).

Kept out of the test module so each suite stays under the file-size gate and the
allocator tests can reuse the same 225 cases. No third-party dependency: the
"random" cases are drawn from a fixed seed, so a failure is reproducible from the
seed alone.
"""

from __future__ import annotations

import json
import random
import re

SEED = 20261016
SLUG_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
MAX_CHARS = 64

# Letters, digits, spaces, the punctuation the slugify regex treats as a
# separator, combining marks and emoji.
ALPHABET = (
    "abcdefghijklmnopqrstuvwxyz"
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    "0123456789"
    " "
    "-_./\\#"
    "\u0301\u0308"
    "\U0001F3A8\U0001F600"
)

CORPUS = [
    "",
    " ",
    "---",
    "-a-",
    "A B",
    "  many   spaces  ",
    "Ünïcödé Tïtlé",
    "日本語",
    "emoji 🎨 skin",
    "a" * 64,
    "a" * 65,
    "a" * 300,
    "tab\there",
    "line\nbreak",
    "null\x00byte",
    "dot.dot",
    "slash/slash",
    "back\\slash",
    "#hash",
    "__",
    "0",
    "1 leading digit",
    "mixed-CASE-Name",
    "a--b",
    "a - b",
]

_rng = random.Random(SEED)
RANDOM_CASES = [
    "".join(_rng.choice(ALPHABET) for _ in range(_rng.randint(0, 40)))
    for _ in range(200)
]
del _rng

CASES = [(f"corpus[{i}]", value) for i, value in enumerate(CORPUS)] + [
    (f"random[{i}]", value) for i, value in enumerate(RANDOM_CASES)
]

TOTAL_CASES = len(CASES)

class CaseFailures:
    """Collect every failing case, then assert ONCE with all of them.

    A loop that raises on the first bad case reports a fix one round at a time;
    this reports the whole set in one run, each line carrying the seed and the
    case id so the failure is reproducible without a re-run.
    """

    def __init__(self) -> None:
        self.items: list[str] = []

    def check(self, condition: bool, case_id: str, value: object, message: str) -> None:
        if not condition:
            self.items.append(f"seed={SEED} case={case_id} value={value!r}: {message}")

    def report(self) -> str:
        head = f"{len(self.items)} case(s) failed"
        return head + "\n" + "\n".join(self.items)

def parse_json(text: str, what: str):
    """Parse JSON, failing with WHAT was being parsed and the raw text.

    A bare `json.loads` here reports a ValueError with a column offset and no
    context at all; the object under test is a subprocess's stdout, and knowing
    which stream failed and what it held is the whole diagnosis.
    """
    try:
        return json.loads(text)
    except ValueError as exc:
        raise AssertionError(f"{what} was not JSON ({exc}); raw: {text[:400]!r}") from exc
