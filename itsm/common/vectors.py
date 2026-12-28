"""Qdrant vector store (REST API, no client library), shared by the AI features.

    QDRANT_URL                   e.g. http://itsm-qdrant:6333
    QDRANT_API_KEY               optional (sent as the api-key header)
    QDRANT_COLLECTION            support documentation chunks (default itsm_support_docs)
    QDRANT_TEMPLATE_COLLECTION   template assistant: templates + past tickets (default itsm_template_intents)

Support docs: one collection holds every product's chunks. Each point's payload carries the
product key and an index generation; re-indexing writes a new generation, switches the
product to it, then deletes the old one, so searches never see a half-built index.

Every function takes an optional `coll`; it defaults to the support collection.
"""
import os
import uuid

import httpx

from itsm.common.service import log


def _cfg() -> tuple[str, dict, str]:
    url = os.environ.get("QDRANT_URL", "").rstrip("/")
    key = os.environ.get("QDRANT_API_KEY", "")
    return url, ({"api-key": key} if key else {}), os.environ.get("QDRANT_COLLECTION", "itsm_support_docs")


def _coll(coll: str | None) -> str:
    return coll or _cfg()[2]


def configured() -> bool:
    return bool(_cfg()[0])


async def _req(method: str, path: str, json: dict | None = None, ok404: bool = False) -> dict | None:
    url, headers, _ = _cfg()
    if not url:
        raise RuntimeError("QDRANT_URL is not set")
    async with httpx.AsyncClient(timeout=60) as client:
        resp = await client.request(method, f"{url}{path}", json=json, headers=headers)
    if ok404 and resp.status_code == 404:
        return None
    if resp.status_code >= 400:
        raise RuntimeError(f"Qdrant {method} {path} returned {resp.status_code}: {resp.text[:300]}")
    return resp.json()


async def healthy() -> bool:
    try:
        await _req("GET", "/collections")
        return True
    except (RuntimeError, httpx.HTTPError):
        return False


async def ensure_collection(size: int, coll: str | None = None,
                            indexes: tuple[str, ...] = ("product", "gen")) -> bool:
    """Create the collection if needed (recreated if the dimension changed). True if (re)created."""
    coll = _coll(coll)
    info = await _req("GET", f"/collections/{coll}", ok404=True)
    if info:
        have = info["result"]["config"]["params"]["vectors"]["size"]
        if have == size:
            return False
        # The embedding model changed: the old vectors are unusable.
        log.warning("Qdrant collection %s has dimension %s, model gives %s: recreating", coll, have, size)
        await _req("DELETE", f"/collections/{coll}")
    await _req("PUT", f"/collections/{coll}", {"vectors": {"size": size, "distance": "Cosine"}})
    for fld in indexes:
        await _req("PUT", f"/collections/{coll}/index?wait=true", {"field_name": fld, "field_schema": "keyword"})
    log.info("Qdrant collection %s created (dim %d)", coll, size)
    return True


async def upsert(points: list[tuple[list[float], dict]], batch: int = 64, coll: str | None = None,
                 ids: list[str] | None = None) -> None:
    """Write points; random ids unless `ids` (same order as points) is given."""
    coll = _coll(coll)
    ids = ids or [str(uuid.uuid4()) for _ in points]
    for i in range(0, len(points), batch):
        await _req("PUT", f"/collections/{coll}/points?wait=true", {"points": [
            {"id": pid, "vector": vec, "payload": payload}
            for pid, (vec, payload) in zip(ids[i:i + batch], points[i:i + batch])]})


async def scroll(coll: str | None = None, fields: list[str] | None = None, page: int = 256) -> list[dict]:
    """Every point's id and payload (only `fields` if given), without vectors."""
    coll = _coll(coll)
    out, offset = [], None
    while True:
        body: dict = {"limit": page, "with_payload": fields or True, "with_vector": False}
        if offset is not None:
            body["offset"] = offset
        res = await _req("POST", f"/collections/{coll}/points/scroll", body, ok404=True)
        if not res:
            return out
        out += [{"id": p["id"], **(p.get("payload") or {})} for p in res["result"]["points"]]
        offset = res["result"].get("next_page_offset")
        if offset is None:
            return out


async def delete_ids(ids: list[str], coll: str | None = None) -> None:
    if ids:
        await _req("POST", f"/collections/{_coll(coll)}/points/delete?wait=true", {"points": ids}, ok404=True)


async def delete_product(product: str, keep_gen: str | None = None) -> None:
    """Delete a product's points, except those of keep_gen."""
    flt: dict = {"must": [{"key": "product", "match": {"value": product}}]}
    if keep_gen:
        flt["must_not"] = [{"key": "gen", "match": {"value": keep_gen}}]
    await _req("POST", f"/collections/{_coll(None)}/points/delete?wait=true", {"filter": flt}, ok404=True)


async def delete_gen(product: str, gen: str) -> None:
    await _req("POST", f"/collections/{_coll(None)}/points/delete?wait=true", {"filter": {"must": [
        {"key": "product", "match": {"value": product}}, {"key": "gen", "match": {"value": gen}}]}}, ok404=True)


async def query(vector: list[float], match: dict[str, str] | None = None, limit: int = 6,
                score_threshold: float = 0.0, coll: str | None = None) -> list[dict]:
    """[{score, **payload}] best first, filtered on exact payload matches."""
    body: dict = {"vector": vector, "limit": limit, "with_payload": True, "score_threshold": score_threshold}
    if match:
        body["filter"] = {"must": [{"key": k, "match": {"value": v}} for k, v in match.items()]}
    res = await _req("POST", f"/collections/{_coll(coll)}/points/search", body, ok404=True)
    return [{"score": round(p["score"], 4), **p["payload"]} for p in (res or {}).get("result", [])]


async def search(vector: list[float], product: str, gen: str, limit: int = 6,
                 score_threshold: float = 0.0) -> list[dict]:
    """Support docs: [{score, title, url, heading, text}] best first."""
    return await query(vector, {"product": product, "gen": gen}, limit, score_threshold)
