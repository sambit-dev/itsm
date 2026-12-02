"""AI assistant: helps admins design service request templates by chat.

Talks to any OpenAI-compatible chat-completions API (vLLM, Azure OpenAI, OpenAI, Ollama…):
    LLM_BASE_URL    e.g. http://vllm-qwen35-9b.llm.svc.cluster.local:8000/v1
    LLM_MODEL       e.g. qwen3.5-9b
    LLM_API_KEY     bearer token (optional)
    LLM_EXTRA_BODY  JSON merged into every request, e.g. {"chat_template_kwargs": {"enable_thinking": false}}
    LLM_TIMEOUT     seconds (default 180)

The model proposes templates through a `propose_template` tool. Every proposal is
validated against the same schema the request service enforces; invalid proposals are
sent back to the model with the errors (up to two repair rounds). Nothing is saved
here: the admin reviews the preview and saves it through the request service.
"""
import json
import os
import re
from typing import Literal

import httpx
from fastapi import Depends, HTTPException
from pydantic import BaseModel, Field, ValidationError

from itsm.common.service import Caller, call_service, get_caller, log, require_perm, simple_app
from itsm.common.templates import CATEGORIES, FIELD_TYPES, TemplateSpec

app = simple_app("AI assistant")
REQUEST_URL = os.environ.get("REQUEST_URL", "http://request:8000").rstrip("/")
MAX_REPAIRS = 2


def llm_config() -> dict:
    return {
        "base_url": os.environ.get("LLM_BASE_URL", "").rstrip("/"),
        "model": os.environ.get("LLM_MODEL", ""),
        "api_key": os.environ.get("LLM_API_KEY", ""),
        "extra": json.loads(os.environ.get("LLM_EXTRA_BODY") or "{}"),
        "timeout": float(os.environ.get("LLM_TIMEOUT", "180")),
    }


PROPOSE_TOOL = {
    "type": "function",
    "function": {
        "name": "propose_template",
        "description": "Propose a complete service request template (always the full template, not a diff).",
        "parameters": {
            "type": "object",
            "required": ["key", "name", "description", "category", "fields"],
            "properties": {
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
- If the admin's description is enough, call propose_template right away with a complete template. \
Ask at most one short clarifying question, and only when you genuinely cannot guess.
- When the admin asks for changes, call propose_template again with the full updated template.
- After proposing, reply in one or two plain sentences summarising the form. Don't repeat the fields as a list.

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

Existing template keys: {existing}"""


class ChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=8000)


class ChatIn(BaseModel):
    messages: list[ChatMessage] = Field(min_length=1, max_length=40)
    draft: dict | None = None  # the template currently shown in the preview, if any


def _clean(text: str | None) -> str:
    return re.sub(r"<think>.*?</think>", "", text or "", flags=re.S).strip()


async def _complete(cfg: dict, messages: list[dict]) -> dict:
    body = {"model": cfg["model"], "messages": messages, "tools": [PROPOSE_TOOL], "tool_choice": "auto",
            "temperature": 0.3, "max_tokens": 4000, **cfg["extra"]}
    headers = {"Authorization": f"Bearer {cfg['api_key']}"} if cfg["api_key"] else {}
    try:
        async with httpx.AsyncClient(timeout=cfg["timeout"]) as client:
            resp = await client.post(f"{cfg['base_url']}/chat/completions", json=body, headers=headers)
    except httpx.HTTPError as e:
        log.error("LLM request failed: %s", e)
        raise HTTPException(502, f"The language model is unreachable ({type(e).__name__})")
    if resp.status_code >= 400:
        log.error("LLM returned %s: %s", resp.status_code, resp.text[:500])
        raise HTTPException(502, f"The language model returned an error ({resp.status_code})")
    return resp.json()["choices"][0]["message"]


def _validate(args: dict) -> tuple[dict | None, list[str]]:
    try:
        return TemplateSpec(**args).model_dump(), []
    except ValidationError as e:
        return None, [f"{'.'.join(str(p) for p in err['loc'])}: {err['msg']}" for err in e.errors()]


@app.get("/status")
async def status(caller: Caller = Depends(get_caller)):
    require_perm(caller, "admin.templates")
    cfg = llm_config()
    if not cfg["base_url"] or not cfg["model"]:
        return {"configured": False, "reachable": False, "model": None}
    headers = {"Authorization": f"Bearer {cfg['api_key']}"} if cfg["api_key"] else {}
    try:
        async with httpx.AsyncClient(timeout=5) as client:
            reachable = (await client.get(f"{cfg['base_url']}/models", headers=headers)).status_code < 400
    except httpx.HTTPError:
        reachable = False
    return {"configured": True, "reachable": reachable, "model": cfg["model"]}


@app.post("/template-chat")
async def template_chat(body: ChatIn, caller: Caller = Depends(get_caller)):
    require_perm(caller, "admin.templates")
    cfg = llm_config()
    if not cfg["base_url"] or not cfg["model"]:
        raise HTTPException(503, "The AI assistant is not configured (LLM_BASE_URL / LLM_MODEL)")

    existing = await call_service("GET", f"{REQUEST_URL}/templates?include_inactive=true", caller=caller)
    system = SYSTEM_PROMPT.format(categories=", ".join(CATEGORIES), types=", ".join(FIELD_TYPES),
                                  existing=", ".join(t["key"] for t in existing) or "(none)")
    if body.draft:
        system += "\n\nThe template currently in the admin's preview:\n" + json.dumps(body.draft)
    messages: list[dict] = [{"role": "system", "content": system}]
    messages += [m.model_dump() for m in body.messages]

    template, errors = None, []
    for attempt in range(MAX_REPAIRS + 1):
        msg = await _complete(cfg, messages)
        calls = [c for c in (msg.get("tool_calls") or []) if c.get("function", {}).get("name") == "propose_template"]
        if not calls:
            return {"reply": _clean(msg.get("content")) or "Could you tell me a bit more about the request?",
                    "template": template, "errors": errors}
        call = calls[-1]
        try:
            args = json.loads(call["function"]["arguments"] or "{}")
        except json.JSONDecodeError as e:
            args, errors = None, [f"arguments are not valid JSON: {e}"]
        if args is not None:
            template, errors = _validate(args)
        if template:
            reply = _clean(msg.get("content"))
            if not reply:  # ask the model for its short summary
                messages += [{"role": "assistant", "content": msg.get("content") or "", "tool_calls": [call]},
                             {"role": "tool", "tool_call_id": call.get("id", "call_0"),
                              "content": "Valid. The admin now sees the preview. Summarise it in one or two sentences."}]
                follow = await _complete(cfg, messages)
                reply = _clean(follow.get("content")) or f"Here is a draft of “{template['name']}”."
            log.info("Assistant proposed template %s for %s (attempt %d)", template["key"], caller.username, attempt + 1)
            return {"reply": reply, "template": template, "errors": []}
        log.info("Assistant proposal invalid (attempt %d): %s", attempt + 1, errors)
        messages += [{"role": "assistant", "content": msg.get("content") or "", "tool_calls": [call]},
                     {"role": "tool", "tool_call_id": call.get("id", "call_0"),
                      "content": "The template is invalid:\n- " + "\n- ".join(errors) +
                                 "\nCall propose_template again with a corrected, complete template."}]
    return {"reply": "I couldn't produce a valid template. Could you rephrase or simplify the request?",
            "template": None, "errors": errors}
