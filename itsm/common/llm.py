"""OpenAI-compatible chat and embeddings client shared by the AI features.

Configured through the environment (same variables for every service):
    LLM_BASE_URL     e.g. http://litellm.llm.svc.cluster.local:4000/v1
    LLM_MODEL        chat model, e.g. qwen3.5-9b
    LLM_API_KEY      bearer token (optional)
    LLM_EXTRA_BODY   JSON merged into every chat request
    LLM_TIMEOUT      seconds (default 180)
    EMBEDDING_MODEL  embeddings model on the same base URL, e.g. qwen3-embedding-0.6b
    EMBEDDING_BASE_URL / EMBEDDING_API_KEY   only if embeddings are served elsewhere
"""
import json
import os
import re

import httpx
from fastapi import HTTPException

from .service import log


def config() -> dict:
    base = os.environ.get("LLM_BASE_URL", "").rstrip("/")
    key = os.environ.get("LLM_API_KEY", "")
    return {
        "base_url": base,
        "model": os.environ.get("LLM_MODEL", ""),
        "api_key": key,
        "extra": json.loads(os.environ.get("LLM_EXTRA_BODY") or "{}"),
        "timeout": float(os.environ.get("LLM_TIMEOUT", "180")),
        "embed_base_url": (os.environ.get("EMBEDDING_BASE_URL") or base).rstrip("/"),
        "embed_model": os.environ.get("EMBEDDING_MODEL", ""),
        "embed_api_key": os.environ.get("EMBEDDING_API_KEY") or key,
    }


def chat_configured() -> bool:
    c = config()
    return bool(c["base_url"] and c["model"])


def embeddings_configured() -> bool:
    c = config()
    return bool(c["embed_base_url"] and c["embed_model"])


def _headers(key: str) -> dict:
    return {"Authorization": f"Bearer {key}"} if key else {}


def clean(text: str | None) -> str:
    """Drop any <think> block a reasoning model left in its answer."""
    return re.sub(r"<think>.*?</think>", "", text or "", flags=re.S).strip()


async def chat(messages: list[dict], tools: list[dict] | None = None, tool_choice="auto",
               temperature: float = 0.2, max_tokens: int = 3000) -> dict:
    """One chat completion; returns the assistant message. Raises HTTPException 502/503."""
    c = config()
    if not c["base_url"] or not c["model"]:
        raise HTTPException(503, "The AI assistant is not configured (LLM_BASE_URL / LLM_MODEL)")
    body = {"model": c["model"], "messages": messages, "temperature": temperature,
            "max_tokens": max_tokens, **c["extra"]}
    if tools:
        body |= {"tools": tools, "tool_choice": tool_choice}
    try:
        async with httpx.AsyncClient(timeout=c["timeout"]) as client:
            resp = await client.post(f"{c['base_url']}/chat/completions", json=body, headers=_headers(c["api_key"]))
    except httpx.HTTPError as e:
        log.error("LLM request failed: %s", e)
        raise HTTPException(502, f"The language model is unreachable ({type(e).__name__})")
    if resp.status_code >= 400:
        log.error("LLM returned %s: %s", resp.status_code, resp.text[:500])
        raise HTTPException(502, f"The language model returned an error ({resp.status_code})")
    return resp.json()["choices"][0]["message"]


async def embed(texts: list[str], batch: int = 32) -> list[list[float]]:
    """Embedding vectors for texts, in order. Raises RuntimeError when unavailable."""
    c = config()
    if not c["embed_model"]:
        raise RuntimeError("EMBEDDING_MODEL is not set")
    out: list[list[float]] = []
    async with httpx.AsyncClient(timeout=c["timeout"]) as client:
        for i in range(0, len(texts), batch):
            resp = await client.post(f"{c['embed_base_url']}/embeddings", headers=_headers(c["embed_api_key"]),
                                     json={"model": c["embed_model"], "input": texts[i:i + batch]})
            if resp.status_code >= 400:
                raise RuntimeError(f"embeddings API returned {resp.status_code}: {resp.text[:300]}")
            data = sorted(resp.json()["data"], key=lambda d: d["index"])
            out += [d["embedding"] for d in data]
    return out
