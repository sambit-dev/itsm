"""AI assistant: helps admins design service request templates by chat.

Talks to any OpenAI-compatible API through itsm.common.llm (LLM_* and EMBEDDING_MODEL).

Before drafting, the assistant works out what the admin is asking for with the embedding
model (see intent.py): the request is compared, in Qdrant, with every existing template and
with recent tickets. The closest forms (a near-duplicate is flagged), and the past tickets
that ask for the same thing, go to the language model as evidence, so the new form reuses
the catalogue's conventions and asks for what requesters actually needed to provide.

The model proposes templates through a `propose_template` tool. Every proposal is
validated against the same schema the request service enforces; invalid proposals are
sent back to the model with the errors (up to two repair rounds). Nothing is saved
here: the admin reviews the preview and saves it through the request service.
"""
import asyncio
import json
import os
from typing import Literal

import httpx

from fastapi import Depends, HTTPException
from pydantic import BaseModel, Field, ValidationError

from itsm.common import llm
from itsm.common.service import Caller, call_service, get_caller, log, require_perm, simple_app
from itsm.common.templates import CATEGORIES, FIELD_TYPES, TemplateSpec

from . import intent

app = simple_app("AI assistant")
REQUEST_URL = os.environ.get("REQUEST_URL", "http://request:8000").rstrip("/")
MAX_REPAIRS = 2


@app.on_event("startup")
async def _warm_intent_index():
    if intent.enabled():
        asyncio.create_task(intent.sync(force=True))


PROPOSE_TOOL = {
    "type": "function",
    "function": {
        "name": "propose_template",
        "description": "Propose a complete service request template (always the full template, not a diff).",
        "parameters": {
            "type": "object",
            "required": ["key", "name", "description", "category", "fields", "intent"],
            "properties": {
                "intent": {"type": "string",
                           "description": "One sentence: what employees will use this form to ask for, and why"},
                "based_on": {"type": "array", "items": {"type": "string"},
                             "description": "Template keys and ticket numbers from the intent analysis that "
                                            "shaped this form (empty if none were relevant)"},
                "key": {"type": "string", "description": "kebab-case id, e.g. laptop-request"},
                "name": {"type": "string", "description": "Short title shown to employees"},
                "description": {"type": "string", "description": "One sentence: when to use this form"},
                "category": {"type": "string", "enum": list(CATEGORIES)},
                "fields": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["key", "label", "type", "required"],
                        "properties": {
                            "key": {"type": "string", "description": "snake_case id"},
                            "label": {"type": "string"},
                            "type": {"type": "string", "enum": list(FIELD_TYPES)},
                            "required": {"type": "boolean"},
                            "options": {"type": "array", "items": {"type": "string"},
                                        "description": "Only for type select: 2 or more choices"},
                            "help": {"type": "string", "description": "Optional hint under the field"},
                            "placeholder": {"type": "string"},
                        },
                    },
                },
            },
        },
    },
}

SYSTEM_PROMPT = """You help an IT service-desk administrator design service request templates: the forms \
employees fill in to request something. Every request is reviewed by the Security team and then \
implemented by the Network team.

How to work:
- First understand the intent: what employees need, and what the teams need from them to deliver it. \
Use the intent analysis below (semantic search over the existing forms and past tickets).
- If an existing form already covers the request (marked NEAR-DUPLICATE), don't silently create a \
second one: say which form it is and ask whether to extend that form or create a separate one. If the \
admin wants it extended, propose the full updated template with that form's existing key.
- Otherwise, if the description is enough, call propose_template right away with a complete template. \
Ask at most one short clarifying question, and only when you genuinely cannot guess.
- Ground the fields in the data: when past tickets ask for the same thing, include the details those \
requesters gave (or had to be asked for) as fields, and turn values that recur into select options. \
Follow the conventions of related forms (field keys, labels, option wording, the justification field).
- List in based_on every ticket number whose details shaped a field, and the template keys whose \
conventions you followed.
- When the admin asks for changes, call propose_template again with the full updated template.
- After proposing, reply in one or two plain sentences: what the form is for and, if past tickets \
shaped it, say so briefly (e.g. "based on 3 similar requests"). Don't repeat the fields as a list. \
Plain text only: no Markdown.

Template rules:
- key: kebab-case (e.g. "laptop-request"), unique; must not be one of the existing keys listed below \
unless the admin is editing that template.
- category: one of {categories}.
- 3 to 10 fields, most important first. Field key: snake_case. Field types: {types}.
- Use "select" with 2+ options whenever answers come from a fixed list; "date" for dates; "number" for \
quantities; "checkbox" for a single yes/no confirmation; "textarea" for free text longer than a line.
- Mark fields required only when the request can't be processed without them.
- Add a required "justification" textarea for anything granting access or changing security.
- Don't ask for passwords or other secrets.
- Don't ask for the requester's own name, email or employee details: the ticket already records who raised it.

Existing template keys: {existing}"""


class ChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=8000)


class ChatIn(BaseModel):
    messages: list[ChatMessage] = Field(min_length=1, max_length=40)
    draft: dict | None = None  # the template currently shown in the preview, if any


def _validate(args: dict) -> tuple[dict | None, list[str]]:
    try:
        return TemplateSpec(**args).model_dump(), []
    except ValidationError as e:
        return None, [f"{'.'.join(str(p) for p in err['loc'])}: {err['msg']}" for err in e.errors()]


def _intent_query(messages: list[ChatMessage]) -> str:
    """What to embed: the admin's recent messages, the newest last (follow-ups refine the first)."""
    said = [m.content.strip() for m in messages if m.role == "user"]
    return "\n".join(said[:1] + said[1:][-2:])


def _intent_prompt(found: dict | None) -> str:
    if found is None:
        return "\n\nIntent analysis: unavailable (no embedding model or vector store); rely on the description."
    out = ["\n\nIntent analysis (cosine similarity between the admin's request and the data, 0-1):"]
    if found["templates"]:
        out.append("Existing forms closest to this request:")
        for t in found["templates"]:
            flag = " NEAR-DUPLICATE" if t["key"] == found["duplicate_of"] else ""
            inactive = " (inactive)" if not t.get("active", True) else ""
            out.append(f"- {t['key']} \"{t['name']}\"{inactive} similarity {t['score']:.2f}{flag}: {t['description']}\n"
                       f"  fields: " + json.dumps([{k: f[k] for k in ("key", "label", "type", "required", "options")
                                                    if f.get(k) not in (None, [], "")} for f in t["fields"]]))
    else:
        out.append("No existing form is close to this request: it is new to the catalogue.")
    if found["tickets"]:
        out.append(f"Past tickets asking for something similar ({len(found['tickets'])}):")
        for t in found["tickets"]:
            line = f"- {t['number']} ({t['type']}"
            line += f", form \"{t['template_name']}\"" if t.get("template_name") else ""
            line += f", {t['status']}) similarity {t['score']:.2f}: {t['title']}"
            if t.get("description"):
                line += f" | {t['description'][:300]}"
            if t.get("answers"):
                line += " | " + "; ".join(f"{a['label']}: {str(a['value'])[:120]}" for a in t["answers"])
            out.append(line)
    else:
        out.append("No past tickets ask for something similar.")
    return "\n".join(out)


def _evidence(found: dict | None, used: list[str]) -> dict | None:
    """What the portal shows next to the draft (no field lists or ticket text)."""
    if found is None:
        return None
    used = set(used or [])
    return {
        "duplicate_of": found["duplicate_of"],
        "templates": [{"key": t["key"], "name": t["name"], "score": t["score"], "active": t.get("active", True),
                       "used": t["key"] in used} for t in found["templates"]],
        "tickets": [{"type": t["type"], "number": t["number"], "id": t["id"], "title": t["title"],
                     "score": t["score"], "used": t["number"] in used} for t in found["tickets"]],
    }


@app.get("/status")
async def status(caller: Caller = Depends(get_caller)):
    require_perm(caller, "admin.templates")
    cfg = llm.config()
    out = {"configured": llm.chat_configured(), "reachable": False, "model": cfg["model"] or None,
           "intent": intent.status()}
    if not out["configured"]:
        return out
    headers = {"Authorization": f"Bearer {cfg['api_key']}"} if cfg["api_key"] else {}
    try:
        async with httpx.AsyncClient(timeout=5) as client:
            out["reachable"] = (await client.get(f"{cfg['base_url']}/models", headers=headers)).status_code < 400
    except httpx.HTTPError:
        out["reachable"] = False
    return out


@app.post("/intent/sync")
async def intent_sync(caller: Caller = Depends(get_caller)):
    """Re-read templates and tickets into the vector store now (normally at most once a minute)."""
    require_perm(caller, "admin.templates")
    if not intent.enabled():
        raise HTTPException(503, "Intent analysis needs EMBEDDING_MODEL and QDRANT_URL")
    await intent.sync(force=True)
    return intent.status()


@app.post("/template-chat")
async def template_chat(body: ChatIn, caller: Caller = Depends(get_caller)):
    require_perm(caller, "admin.templates")
    if not llm.chat_configured():
        raise HTTPException(503, "The AI assistant is not configured (LLM_BASE_URL / LLM_MODEL)")

    existing = await call_service("GET", f"{REQUEST_URL}/templates?include_inactive=true", caller=caller)
    existing_keys = {t["key"] for t in existing}
    # Ticket evidence only for admins who may see every ticket.
    found = await intent.analyse(_intent_query(body.messages), include_tickets=caller.can("ticket.view_all"))

    system = SYSTEM_PROMPT.format(categories=", ".join(CATEGORIES), types=", ".join(FIELD_TYPES),
                                  existing=", ".join(sorted(existing_keys)) or "(none)")
    system += _intent_prompt(found)
    if body.draft:
        system += "\n\nThe template currently in the admin's preview:\n" + json.dumps(body.draft)
    messages: list[dict] = [{"role": "system", "content": system}]
    messages += [m.model_dump() for m in body.messages]

    def result(reply: str, template: dict | None, errors: list[str], args: dict | None = None) -> dict:
        args = args or {}
        return {"reply": reply, "template": template, "errors": errors,
                "intent": {"summary": (args.get("intent") or "").strip() or None,
                           **(_evidence(found, args.get("based_on") or []) or {"available": False})},
                "existing": bool(template and template["key"] in existing_keys)}

    # A near-duplicate on the first turn: don't let the model draft a second form; it asks first.
    first_turn = sum(1 for m in body.messages if m.role == "user") == 1
    if found and found["duplicate_of"] and first_turn and not body.draft:
        dup = next(t for t in found["templates"] if t["key"] == found["duplicate_of"])
        messages[0]["content"] += (f"\n\nThe existing form {dup['key']} \"{dup['name']}\" already covers this request. "
                                   "Don't draft anything now. In two or three plain sentences, tell the admin that "
                                   "this form exists, what it already asks for, and ask whether to extend it "
                                   "(and with what) or create a separate form.")
        msg = await llm.chat(messages, temperature=0.3, max_tokens=600)
        reply = llm.clean(msg.get("content")) or (f"The existing form “{dup['name']}” already covers this. "
                                                  "Should I extend it, or create a separate form?")
        log.info("Assistant found near-duplicate %s for %s", dup["key"], caller.username)
        return result(reply, None, [])

    template, errors = None, []
    for attempt in range(MAX_REPAIRS + 1):
        msg = await llm.chat(messages, tools=[PROPOSE_TOOL], temperature=0.3, max_tokens=4000)
        calls = [c for c in (msg.get("tool_calls") or []) if c.get("function", {}).get("name") == "propose_template"]
        if not calls:
            return result(llm.clean(msg.get("content")) or "Could you tell me a bit more about the request?",
                          template, errors)
        call = calls[-1]
        try:
            args = json.loads(call["function"]["arguments"] or "{}")
        except json.JSONDecodeError as e:
            args, errors = None, [f"arguments are not valid JSON: {e}"]
        if args is not None:
            template, errors = _validate({k: v for k, v in args.items() if k not in ("intent", "based_on")})
        if template:
            reply = llm.clean(msg.get("content"))
            if not reply:  # ask the model for its short summary
                messages += [{"role": "assistant", "content": msg.get("content") or "", "tool_calls": [call]},
                             {"role": "tool", "tool_call_id": call.get("id", "call_0"),
                              "content": "Valid. The admin now sees the preview. Summarise it in one or two "
                                         "plain sentences."}]
                follow = await llm.chat(messages, temperature=0.3, max_tokens=600)
                reply = llm.clean(follow.get("content")) or f"Here is a draft of “{template['name']}”."
            log.info("Assistant proposed template %s for %s (attempt %d, based on %s)", template["key"],
                     caller.username, attempt + 1, args.get("based_on"))
            return result(reply, template, [], args)
        log.info("Assistant proposal invalid (attempt %d): %s", attempt + 1, errors)
        messages += [{"role": "assistant", "content": msg.get("content") or "", "tool_calls": [call]},
                     {"role": "tool", "tool_call_id": call.get("id", "call_0"),
                      "content": "The template is invalid:\n- " + "\n- ".join(errors) +
                                 "\nCall propose_template again with a corrected, complete template."}]
    return result("I couldn't produce a valid template. Could you rephrase or simplify the request?", None, errors)
