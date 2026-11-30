"""One rule, applied to every tool the plugin registers.

A model must be able to call a tool from its schema alone: closed to unknown
keys, every field typed and described, and every OPTIONAL field saying what
happens when it is omitted (a declared default, or a described derivation).
Kept here rather than in one test module because both tools' suites assert it,
and a rule that lives in one file quietly stops covering the next tool.
"""

from __future__ import annotations

import json


def assert_closed_schema(schema: dict, required: set[str], name: str = "") -> None:
    """Check BOTH layers: the outer tool shape, then the closed parameters.

    The outer layer is what the host reads — ``schema["parameters"]``
    (``tools/registry.py:852-856``) — and a schema written as a bare parameters
    object passes every inner check while handing the model a tool with no
    arguments, because the sanitizer substitutes ``{}`` for the missing key
    (``tools/schema_sanitizer.py:141-144``). So the outer shape is asserted
    first and is not optional.
    """
    assert set(schema) == {"name", "description", "parameters"}, (
        f"a registration schema must be exactly name/description/parameters, got {sorted(schema)}"
    )
    assert schema["name"], "a registration schema must carry the tool name"
    if name:
        assert schema["name"] == name, f"schema name {schema['name']!r} != registered {name!r}"
    assert schema["description"].strip(), "a registration schema must carry its description"

    params = schema["parameters"]
    assert params["type"] == "object"
    assert params["additionalProperties"] is False
    assert set(params["required"]) == required
    assert set(params["required"]) <= set(params["properties"])
    assert "$ref" not in json.dumps(params), "a $ref would need a second document"
    for field, spec in params["properties"].items():
        assert "type" in spec, f"{field} declares no type"
        assert spec.get("description"), f"{field} declares no description"
        if field not in params["required"]:
            assert "default" in spec or "Default" in spec["description"], (
                f"optional field {field} does not say what omitting it does"
            )
