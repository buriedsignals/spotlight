"""Records the OAuth answers of a Field Press server (FastMCP OAuth proxy) for
Spotlight's fake Editorial service. Run from a Field Press checkout with its
virtual environment:

    cd <fieldpress-app checkout> && .venv/bin/python <this file> <out.json>

It builds Field Press's own test app (in-memory adapters, its
FakeIdentityProvider) and talks to it over ASGI, so no port, database or Auth0
is needed. The client is registered dynamically (DCR): a local server can only
resolve the staging client-ID document, which this recording does not need.
Token values are replaced by their length and character class.
"""
import asyncio
import json
import re
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, ".")

import fastmcp  # noqa: E402
from tests.unit.api import helpers as h  # noqa: E402
from tests.unit.config.helpers import some_config  # noqa: E402

SAFE = re.compile(r"^[A-Za-z0-9._~+/=-]+$")


def shape(tokens: dict) -> dict:
    out = {}
    for key, value in tokens.items():
        if key in ("access_token", "refresh_token", "id_token"):
            out[key] = {"length": len(value), "keychain_safe_charset": bool(SAFE.match(value)), "jwt_segments": value.count(".") + 1}
        else:
            out[key] = value
    return out


def answer(response) -> dict:
    kept = {k: v for k, v in response.headers.items() if k in ("www-authenticate", "location", "content-type", "cache-control")}
    try:
        body = response.json()
    except Exception:
        body = response.text[:300]
    return {"status": response.status_code, "headers": kept, "body": body}


async def main(out: str) -> None:
    idp = h.FakeIdentityProvider()
    with tempfile.TemporaryDirectory() as state:
        app = h.create_test_app(some_config(Path(state) / "auth"), idp)
        async with app.router.lifespan_context(app), h.asgi_client(app) as http:
            rec: dict = {"recorded_from": {"fastmcp": fastmcp.__version__, "server": h.SERVER, "client_registration": "dcr"}}
            rec["protected_resource"] = {
                path: answer(await http.get(path))
                for path in (
                    "/.well-known/oauth-protected-resource/mcp/",
                    "/.well-known/oauth-protected-resource/mcp",
                    "/.well-known/oauth-protected-resource",
                )
            }
            rec["authorization_server"] = {
                path: answer(await http.get(path))
                for path in (
                    "/.well-known/oauth-authorization-server",
                    "/.well-known/oauth-authorization-server/mcp",
                    "/.well-known/openid-configuration",
                )
            }
            ping = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
            rec["mcp_without_token"] = {
                "POST /mcp/": answer(await http.post("/mcp/", json=ping)),
                "POST /mcp": answer(await http.post("/mcp", json=ping)),
                "GET /mcp/": answer(await http.get("/mcp/")),
                "GET /mcp": answer(await http.get("/mcp")),
            }
            rec["mcp_with_bad_token"] = answer(await http.post("/mcp/", json=ping, headers={"Authorization": "Bearer not-a-token", "Accept": "application/json, text/event-stream"}))

            client_id = await h.register_client(http)
            state_value = await h.start_authorization(http, client_id)
            callback = await http.get("/mcp/auth/callback", params={"code": "idp-code", "state": state_value})
            redirect = urlsplit(callback.headers["location"])
            query = parse_qs(redirect.query)
            rec["callback_redirect"] = {"status": callback.status_code, "target": f"{redirect.scheme}://{redirect.netloc}{redirect.path}", "parameters": sorted(query)}
            code = query["code"][0]
            wrong = await h.exchange_code(http, client_id, "not-the-code")
            rec["token_bad_code"] = answer(wrong)
            first = await h.exchange_code(http, client_id, code)
            tokens = first.json()
            rec["token_code_exchange"] = {"status": first.status_code, "headers": answer(first)["headers"], "body": shape(tokens)}
            rec["token_code_reused"] = answer(await h.exchange_code(http, client_id, code))
            second = await h.refresh(http, client_id, tokens["refresh_token"])
            rotated = second.json()
            rec["token_refresh"] = {"status": second.status_code, "body": shape(rotated), "rotated": rotated.get("refresh_token") != tokens["refresh_token"]}
            rec["token_refresh_reused"] = answer(await h.refresh(http, client_id, tokens["refresh_token"]))
            rec["token_refresh_garbage"] = answer(await h.refresh(http, client_id, "not-a-refresh-token"))
            rec["token_unknown_client"] = answer(await h.refresh(http, "https://unknown.example.test/client.json", rotated["refresh_token"]))
            rec["token_unknown_dcr_client"] = answer(await h.refresh(http, "unknown-client", rotated["refresh_token"]))

            # A denied consent.
            authorize = await h.start_consent(http, client_id)
            rec["authorize"] = {"status": authorize.status_code, "location_path": urlsplit(authorize.headers["location"]).path, "location_parameters": sorted(parse_qs(urlsplit(authorize.headers["location"]).query))}
            consent = await http.get(authorize.headers["location"])
            csrf = re.search(r'name="csrf_token" value="([^"]+)"', consent.text)
            txn = parse_qs(urlsplit(authorize.headers["location"]).query)["txn_id"][0]
            denied = await http.post("/mcp/consent", data={"txn_id": txn, "action": "deny", "csrf_token": csrf.group(1)})
            target = urlsplit(denied.headers.get("location", ""))
            denied_query = parse_qs(target.query)
            rec["consent_denied"] = {
                "status": denied.status_code,
                "target": f"{target.scheme}://{target.netloc}{target.path}",
                "parameters": {k: (v[0] if k != "state" else "<state>") for k, v in denied_query.items()},
            }
            bad = await http.get("/mcp/authorize", params={"response_type": "code", "client_id": "https://unknown.example.test/client.json", "redirect_uri": h.CLIENT_REDIRECT_URI, "code_challenge": "x" * 43, "code_challenge_method": "S256", "state": "s"})
            rec["authorize_unknown_client"] = {"status": bad.status_code, "content_type": bad.headers.get("content-type"), "has_location": "location" in bad.headers}
    Path(out).write_text(json.dumps(rec, indent=2, sort_keys=True) + "\n")


asyncio.run(main(sys.argv[1]))
