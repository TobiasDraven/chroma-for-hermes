"""One rule, applied to every tool the plugin registers.

A model must be able to call a tool from its schema alone: closed to unknown
keys, every field typed and described, and every OPTIONAL field saying what
happens when it is omitted (a declared default, or a described derivation).
Kept here rather than in one test module because both tools' suites assert it,
and a rule that lives in one file quietly stops covering the next tool.
"""

from __future__ import annotations

import json


def assert_closed_schema(schema: dict, required: set[str]) -> None:
    assert schema["type"] == "object"
    assert schema["additionalProperties"] is False
    assert set(schema["required"]) == required
    assert set(schema["required"]) <= set(schema["properties"])
    assert "$ref" not in json.dumps(schema), "a $ref would need a second document"
    for field, spec in schema["properties"].items():
        assert "type" in spec, f"{field} declares no type"
        assert spec.get("description"), f"{field} declares no description"
        if field not in schema["required"]:
            assert "default" in spec or "Default" in spec["description"], (
                f"optional field {field} does not say what omitting it does"
            )
