"""Intent analysis for the template assistant: semantic search over the catalogue and ticket history.

The admin's description of a new form is embedded (EMBEDDING_MODEL) and compared, in Qdrant,
with two kinds of point:
  template   every request template (name, description, field labels)
  ticket     recent request, support and incident tickets (title, description, answers):
             what employees actually ask for, in their own words

The result tells the language model which existing forms already cover the request (a
near-duplicate is flagged so the admin can extend it instead), which forms to take
conventions from, and what information past requesters gave or were missing.

The collection is kept in sync incrementally: each point's id comes from the item's identity
and its payload stores a hash of the embedded text, so only new or changed items are
embedded again, and items that disappeared are deleted. Sync runs at most every SYNC_SECONDS.
"""
import asyncio
import hashlib
import os
import time
import uuid

from itsm.common import llm, vectors
from itsm.common.service import SYSTEM, call_service, log

COLL = os.environ.get("QDRANT_TEMPLATE_COLLECTION", "itsm_template_intents")
REQUEST_URL = os.environ.get("REQUEST_URL", "http://request:8000").rstrip("/")
TICKET_SOURCES = {  # type -> service URL; tickets are read with the system identity
    "request": REQUEST_URL,
    "support": os.environ.get("SUPPORT_URL", "http://support:8000").rstrip("/"),
    "incident": os.environ.get("INCIDENT_URL", "http://incident:8000").rstrip("/"),
}
TICKETS_PER_SOURCE = int(os.environ.get("INTENT_TICKETS_PER_SOURCE", "500"))
SYNC_SECONDS = 60
# Calibrated on qwen3-embedding-0.6b with the query instruction below: a description of an
# existing form scores 0.58-0.67 against it, unrelated forms up to ~0.54, matching tickets
# 0.67-0.77 and unrelated ones up to ~0.47. A near-duplicate must also lead the runner-up
# by DUPLICATE_MARGIN, since neighbouring network forms score close together.
DUPLICATE_SCORE = float(os.environ.get("INTENT_DUPLICATE_SCORE", "0.58"))
DUPLICATE_MARGIN = float(os.environ.get("INTENT_DUPLICATE_MARGIN", "0.05"))
RELATED_SCORE = float(os.environ.get("INTENT_RELATED_SCORE", "0.45"))
TICKET_SCORE = float(os.environ.get("INTENT_TICKET_SCORE", "0.55"))
CATCH_ALL = {"other"}  # the "Something else" form is close to everything and never a duplicate
NS = uuid.UUID("5d7c1d0e-3f3b-4c55-9a51-2b8f1c0e7a10")

# Qwen3-Embedding: queries carry a task instruction, documents are embedded as-is.
QUERY_INSTRUCTION = ("Instruct: Given an IT service-desk administrator's description of a request form "
                     "they want to create, retrieve existing request forms and past employee tickets that "
                     "ask for the same thing\nQuery: ")

_lock = asyncio.Lock()
_state = {"synced_at": 0.0, "templates": 0, "tickets": 0, "error": None}


def enabled() -> bool:
    return vectors.configured() and llm.embeddings_configured()


def _hash(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def _template_text(t: dict) -> str:
    fields = "; ".join(f["label"] + (f" ({', '.join(f['options'])})" if f.get("options") else "") for f in t["fields"])
    return f"Request form: {t['name']}. {t['description']} Category: {t['category']}. Fields: {fields}"


def _ticket_text(t: dict) -> str:
    d = t.get("details") or {}
    parts = [f"{t['type_label']}: {t['title']}."]
    if d.get("template_name"):
        parts.append(f"Form used: {d['template_name']}.")
    if d.get("product_name"):
        parts.append(f"Product: {d['product_name']}.")
    if t.get("description"):
        parts.append(t["description"][:800])
    for a in d.get("answers") or []:
        if a.get("value") not in (None, "", False):
            parts.append(f"{a['label']}: {str(a['value'])[:300]}")
    return " ".join(parts)[:2000]


async def _corpus() -> list[tuple[str, str, dict]]:
    """[(point id, text, payload)] for every template and recent ticket."""
    items = []
    templates = await call_service("GET", f"{REQUEST_URL}/templates?include_inactive=true", caller=SYSTEM)
    for t in templates:
        if t["key"].startswith("e2e-"):
            continue  # forms created by the automated tests
        text = _template_text(t)
        items.append((str(uuid.uuid5(NS, f"template:{t['key']}")), text, {
            "kind": "template", "key": t["key"], "name": t["name"], "category": t["category"],
            "active": t["active"], "description": t["description"], "fields": t["fields"]}))
    for kind, url in TICKET_SOURCES.items():
        try:
            tickets = await call_service("GET", f"{url}/tickets?limit={TICKETS_PER_SOURCE}", caller=SYSTEM, timeout=30)
        except Exception as e:  # one service down shouldn't block the rest
            log.warning("Intent sync: could not list %s tickets: %s", kind, e)
            continue
        for t in tickets:
            if t["title"].startswith("[e2e]"):
                continue  # automated test traffic says nothing about real demand
            d = t.get("details") or {}
            items.append((str(uuid.uuid5(NS, f"ticket:{t['number']}")), _ticket_text(t), {
                "kind": "ticket", "type": kind, "number": t["number"], "id": t["id"], "title": t["title"],
                "template": d.get("template"), "template_name": d.get("template_name"),
                "status": t["status"], "created_at": str(t["created_at"]),
                "answers": [{"label": a["label"], "value": a["value"]} for a in d.get("answers") or []
                            if a.get("value") not in (None, "", False)][:12],
                "description": (t.get("description") or "")[:600]}))
    return items


async def sync(force: bool = False) -> dict:
    """Bring the Qdrant collection up to date with templates and tickets."""
    if not enabled():
        return _state
    async with _lock:
        if not force and time.monotonic() - _state["synced_at"] < SYNC_SECONDS:
            return _state
        try:
            items = await _corpus()
            probe = await llm.embed(["dimension probe"])
            if await vectors.ensure_collection(len(probe[0]), coll=COLL, indexes=("kind",)):
                existing = {}
            else:
                existing = {p["id"]: p.get("h") for p in await vectors.scroll(COLL, fields=["h"])}
            want = {pid: (text, payload) for pid, text, payload in items}
            todo = [(pid, text, payload) for pid, (text, payload) in want.items() if existing.get(pid) != _hash(text)]
            if todo:
                vecs = await llm.embed([text for _, text, _ in todo])
                await vectors.upsert([(v, {**payload, "h": _hash(text)}) for v, (_, text, payload) in zip(vecs, todo)],
                                     coll=COLL, ids=[pid for pid, _, _ in todo])
            stale = [pid for pid in existing if pid not in want]
            await vectors.delete_ids(stale, coll=COLL)
            _state.update(synced_at=time.monotonic(), error=None,
                          templates=sum(1 for _, _, p in items if p["kind"] == "template"),
                          tickets=sum(1 for _, _, p in items if p["kind"] == "ticket"))
            if todo or stale:
                log.info("Intent index: %d embedded, %d removed (%d templates, %d tickets)",
                         len(todo), len(stale), _state["templates"], _state["tickets"])
        except Exception as e:
            _state["error"] = str(e)[:300]
            log.error("Intent index sync failed: %s", e)
        return _state


def status() -> dict:
    return {"enabled": enabled(), "templates": _state["templates"], "tickets": _state["tickets"],
            "error": _state["error"], "model": llm.config()["embed_model"] or None}


async def analyse(text: str, include_tickets: bool) -> dict | None:
    """Closest templates and similar past tickets for the admin's description; None if unavailable."""
    if not enabled():
        return None
    state = await sync()
    if state["error"] and not state["synced_at"]:
        return None
    try:
        vec = (await llm.embed([QUERY_INSTRUCTION + text[:4000]]))[0]
        templates = await vectors.query(vec, {"kind": "template"}, limit=4, score_threshold=RELATED_SCORE, coll=COLL)
        tickets = (await vectors.query(vec, {"kind": "ticket"}, limit=8, score_threshold=TICKET_SCORE, coll=COLL)
                   if include_tickets else [])
    except Exception as e:
        log.error("Intent search failed: %s", e)
        return None
    real = [t for t in templates if t["key"] not in CATCH_ALL]
    dup = real[0] if real and real[0]["score"] >= DUPLICATE_SCORE and real[0].get("active", True) and (
        len(real) == 1 or real[0]["score"] - real[1]["score"] >= DUPLICATE_MARGIN) else None
    return {
        "templates": [{k: t.get(k) for k in ("key", "name", "category", "description", "active", "fields", "score")}
                      for t in templates],
        "tickets": [{k: t.get(k) for k in ("type", "number", "id", "title", "template", "template_name", "status",
                                           "answers", "description", "score")} for t in tickets],
        "duplicate_of": dup["key"] if dup else None,
        "thresholds": {"duplicate": DUPLICATE_SCORE, "margin": DUPLICATE_MARGIN, "related": RELATED_SCORE,
                       "ticket": TICKET_SCORE},
    }
