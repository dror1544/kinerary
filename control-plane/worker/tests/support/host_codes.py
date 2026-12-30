"""Every code the teardown's forced command can put in its answer, read from its source (AST, nothing imported).

The worker stores and shows only codes on its own list (control_plane_worker/trip_delete.py). This reads the host's side
so that the two cannot drift: a code made in a way not understood here is returned as `unread`, never skipped.
"""
from __future__ import annotations

import ast
from pathlib import Path

#: Expressions that only carry a code made elsewhere, which is read where it is made.
PASSED_ON = frozenset({"code", "failure", "reason", "exc.code", "exc.reason", "str(exc)", "outcome.code",
                       "run.slug_conflict.code", "_exception_code(exc)", "td._exception_code(exc)"})
#: `scripts/trip_teardown.py`'s Refused() without a code.
REFUSED_DEFAULT = "refused"


def host_codes(*paths: Path) -> "tuple[set[str], list[str]]":
    found: set[str] = set()
    unread: list[str] = []

    for path in paths:
        def read(node: "ast.expr | None") -> None:
            if node is None or (isinstance(node, ast.Constant) and node.value is None):
                return
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                found.add(node.value)
            elif isinstance(node, ast.IfExp):
                read(node.body)
                read(node.orelse)
            elif isinstance(node, ast.BoolOp):
                for value in node.values:
                    read(value)
            elif ast.unparse(node) in PASSED_ON:
                return
            elif isinstance(node, ast.JoinedStr) and ast.unparse(node).startswith("f'exception:"):
                return                      # a family: the class of an exception, held by exception_classes()
            else:
                unread.append(f"{path.name}:{node.lineno}: {ast.unparse(node)}")

        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                name = ast.unparse(node.func).rsplit(".", 1)[-1]
                keywords = {kw.arg: kw.value for kw in node.keywords}
                if name in ("Refusal", "refuse", "SenderUnavailable"):
                    read(node.args[0])
                elif name == "Refused":
                    given = keywords.get("code") or (node.args[1] if len(node.args) > 1 else None)
                    found.add(REFUSED_DEFAULT) if given is None else read(given)
                elif name == "Outcome":
                    read(keywords.get("code") or (node.args[2] if len(node.args) > 2 else None))
            elif isinstance(node, ast.Assign):
                for target in node.targets:
                    pairs = (zip(target.elts, node.value.elts)
                             if isinstance(target, ast.Tuple) and isinstance(node.value, ast.Tuple) else [(target, node.value)])
                    for to, value in pairs:
                        if isinstance(to, ast.Name) and to.id in ("code", "failure"):
                            read(value)
            elif isinstance(node, ast.Dict):
                for key, value in zip(node.keys, node.values):
                    if isinstance(key, ast.Constant) and key.value in ("code", "reason"):
                        read(value)
            elif isinstance(node, ast.FunctionDef) and node.name in ("verify", "_exception_code"):
                for inner in ast.walk(node):
                    if isinstance(inner, ast.Return):
                        read(inner.value)
    return found, unread


def exception_classes(*paths: Path) -> "set[str]":
    """The names of the exception classes these files define: what `exception:<Class>` can name."""
    names: set[str] = set()
    for path in paths:
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.ClassDef) and any(
                    ast.unparse(base).rsplit(".", 1)[-1].endswith(("Error", "Exception", "Refused", "Interrupted"))
                    for base in node.bases):
                names.add(node.name)
    return names
