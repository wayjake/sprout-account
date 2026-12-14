"""mitmproxy addon: record the Robinhood Banking app's traffic, to learn how it
lists and downloads Gold Card statements and how it renews its login.

    mitmweb --mode wireguard -s scripts/robinhood/capture_addon.py

Writes to ~/robinhood-capture (override with RH_CAPTURE), never inside ~/Work:
the capture holds live login tokens for an account that can trade and withdraw,
and Syncthing would copy it to every machine. Delete the folder when done.

Unlike the Everfit addon this keeps every non-Apple flow, not just JSON:
the token exchange may be form-encoded, statements are likely PDFs, and the
Set-Cookie headers matter for working out how the session is kept alive.
"""
import json, os, re, time
from pathlib import Path
from mitmproxy import http, tls

OUT = Path(os.environ.get("RH_CAPTURE", Path.home() / "robinhood-capture"))
OUT.mkdir(parents=True, exist_ok=True)
os.chmod(OUT, 0o700)
NOISE = re.compile(
    r"(apple\.com|icloud\.com|mzstatic|apple-cloudkit|cdn-apple|aaplimg|push\.apple"
    r"|googleapis\.com|gstatic|doubleclick|crashlytics|app-measurement|sentry\.io"
    r"|branch\.io|appsflyer|amplitude|braze|segment\.io|datadoghq)",
    re.I,
)
TEXT = re.compile(r"(json|text|x-www-form-urlencoded|xml|javascript)", re.I)
seq = 0


def _log(name, line):
    with open(OUT / name, "a") as f:
        f.write(time.strftime("%H:%M:%S ") + line + "\n")


def _body(msg):
    """Decoded body: parsed JSON, form dict, text, or None (binary goes to a file)."""
    if not msg.content:
        return None
    ctype = msg.headers.get("content-type", "")
    if "x-www-form-urlencoded" in ctype:
        return dict(msg.urlencoded_form.items(multi=True))
    if not TEXT.search(ctype):
        return None
    text = msg.get_text(strict=False)
    try:
        return json.loads(text)
    except Exception:
        return text


def _headers(h):
    # dict() would keep only one of several Set-Cookie headers
    out = {}
    for k in h.keys():
        vals = h.get_all(k)
        out[k] = vals if len(vals) > 1 else vals[0]
    return out


def response(flow: http.HTTPFlow):
    global seq
    host = flow.request.pretty_host
    if NOISE.search(host):
        return
    seq += 1
    ctype = flow.response.headers.get("content-type", "")
    _log("hosts.log", f"{seq:05d} {flow.response.status_code} {flow.request.method} "
                      f"{flow.request.pretty_url[:200]} [{ctype[:40]}] {len(flow.response.content or b'')}B")
    slug = re.sub(r"[^A-Za-z0-9]+", "_", flow.request.path.split("?")[0])[:80]
    stem = f"{seq:05d}_{host}{slug}"
    rec = {
        "time": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "method": flow.request.method,
        "url": flow.request.pretty_url,
        "request_headers": _headers(flow.request.headers),
        "request_body": _body(flow.request),
        "status": flow.response.status_code,
        "response_headers": _headers(flow.response.headers),
        "body": _body(flow.response),
    }
    if rec["body"] is None and flow.response.content:
        ext = "pdf" if ("pdf" in ctype or flow.response.content[:4] == b"%PDF") else "bin"
        if ext == "pdf" or len(flow.response.content) < 2_000_000:
            (OUT / f"{stem}.{ext}").write_bytes(flow.response.content)
            rec["body_file"] = f"{stem}.{ext}"
    path = OUT / f"{stem}.json"
    path.write_text(json.dumps(rec, indent=2, default=str))
    os.chmod(path, 0o600)


def tls_failed_client(data: tls.TlsData):
    sni = data.context.client.sni or "?"
    if not NOISE.search(sni):
        _log("tls_failures.log", f"{sni} {data.conn.error}")
