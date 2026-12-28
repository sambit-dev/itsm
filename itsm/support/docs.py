"""Documentation ingestion for support products: crawl, extract readable text, chunk.

A product lists seed URLs. The crawler fetches them, follows links on the same site within
the product's scope (URL prefix) up to max_pages and two hops, honours robots.txt and waits
between requests. Pages are reduced to their main text with headings kept, then split into
chunks of about CHUNK_CHARS characters along heading boundaries.
"""
from __future__ import annotations

import asyncio
import re
from dataclasses import dataclass, field
from html import unescape
from html.parser import HTMLParser
from urllib.parse import urldefrag, urljoin, urlparse
from urllib.robotparser import RobotFileParser

import httpx

from itsm.common.service import log

USER_AGENT = "ITSM-docs-indexer/0.3 (internal service desk; respects robots.txt)"
CHUNK_CHARS = 1400
MIN_PAGE_CHARS = 300
MAX_DEPTH = 2
DELAY_SECONDS = 1.0

SKIP_TAGS = {"script", "style", "noscript", "svg", "nav", "header", "footer", "form", "button", "iframe", "template"}
BLOCK_TAGS = {"p", "div", "section", "article", "main", "br", "tr", "table", "ul", "ol", "pre", "blockquote",
              "h1", "h2", "h3", "h4", "h5", "h6", "li", "dt", "dd"}
VOID_TAGS = {"br", "img", "hr", "input", "meta", "link", "source", "wbr", "area", "base", "col", "embed", "track"}


class _Extractor(HTMLParser):
    """Collects text (headings marked with #), links and the <title>, skipping page chrome."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.links: list[str] = []
        self.title = ""
        self._skip = 0
        self._in_title = False
        self._heading: str | None = None
        self._capture_depth = 0     # inside <article>/<main>
        self.saw_main = False
        self.main_parts: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            href = dict(attrs).get("href")
            if href:
                self.links.append(href)
        if tag in VOID_TAGS:
            if tag == "br":
                self._emit("\n")
            return
        if tag in SKIP_TAGS:
            self._skip += 1
            return
        if tag == "title":
            self._in_title = True
        if tag in ("article", "main"):
            self._capture_depth += 1
            self.saw_main = True
        if tag in BLOCK_TAGS:
            self._emit("\n")
        if re.fullmatch(r"h[1-6]", tag):
            self._emit("#" * min(int(tag[1]), 4) + " ")
        if tag == "li":
            self._emit("- ")

    def handle_endtag(self, tag):
        if tag in VOID_TAGS:
            return
        if tag in SKIP_TAGS:
            self._skip = max(0, self._skip - 1)
            return
        if tag == "title":
            self._in_title = False
        if tag in BLOCK_TAGS:
            self._emit("\n")
        if tag in ("article", "main"):
            self._capture_depth = max(0, self._capture_depth - 1)

    def handle_data(self, data):
        if self._in_title:
            self.title += data
            return
        if not self._skip:
            self._emit(data)

    def _emit(self, s: str):
        self.parts.append(s)
        if self._capture_depth:
            self.main_parts.append(s)


def _normalise(text: str) -> str:
    lines = []
    for line in unescape(text).splitlines():
        line = re.sub(r"[ \t ]+", " ", line).strip()
        if line in ("-", "#", "##", "###", "####"):
            continue
        lines.append(line)
    out = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()
    return out


@dataclass
class Page:
    url: str
    title: str
    text: str
    links: list[str] = field(default_factory=list)


def extract(html: str, url: str) -> Page:
    p = _Extractor()
    p.feed(html)
    text = _normalise("".join(p.main_parts if p.saw_main and p.main_parts else p.parts))
    title = re.sub(r"\s+", " ", p.title).strip()
    title = re.split(r"\s+[|–—-]\s+", title)[0] if title else ""
    if not title:
        m = re.search(r"^# (.+)$", text, flags=re.M)
        title = m.group(1).strip() if m else url
    links = []
    for href in p.links:
        absolute, _ = urldefrag(urljoin(url, href.strip()))
        if absolute.startswith(("http://", "https://")):
            links.append(absolute)
    return Page(url, title, text, links)


def chunk(title: str, text: str, size: int = CHUNK_CHARS) -> list[tuple[str, str]]:
    """Split text into (heading, chunk) pairs, keeping sections together where possible."""
    sections: list[tuple[str, list[str]]] = [("", [])]
    for line in text.splitlines():
        m = re.match(r"^(#{1,4}) (.+)$", line)
        if m:
            heading = m.group(2).strip()
            if heading == title and not sections[-1][1]:
                continue
            sections.append((heading, []))
        elif line.strip():
            sections[-1][1].append(line)
    out: list[tuple[str, str]] = []
    buf_heading, buf = "", ""
    for heading, lines in sections:
        body = "\n".join(lines).strip()
        if not body:
            continue
        piece = (f"{heading}\n{body}" if heading else body)
        if buf and len(buf) + len(piece) + 2 > size:
            out.append((buf_heading, buf))
            buf_heading, buf = "", ""
        if len(piece) > size:              # a long section: split on paragraphs / lines
            for para in re.split(r"\n+", piece):
                if buf and len(buf) + len(para) + 1 > size:
                    out.append((buf_heading or heading, buf))
                    buf_heading, buf = heading, ""
                buf = f"{buf}\n{para}" if buf else para
                buf_heading = buf_heading or heading
                while len(buf) > size:      # a single huge paragraph
                    out.append((buf_heading, buf[:size]))
                    buf = buf[size:]
        else:
            buf = f"{buf}\n\n{piece}" if buf else piece
            buf_heading = buf_heading or heading
    if buf.strip():
        out.append((buf_heading, buf))
    return [(h, c.strip()) for h, c in out if len(c.strip()) > 40]


def default_scope(url: str) -> str:
    """https://help.example.com/en/articles/1-x -> https://help.example.com/en/ (host + first path segment)."""
    u = urlparse(url)
    first = u.path.strip("/").split("/")[0] if u.path.strip("/") else ""
    return f"{u.scheme}://{u.netloc}/" + (f"{first}/" if first else "")


async def crawl(seed_urls: list[str], scope: str, max_pages: int, progress=None) -> tuple[list[Page], list[str]]:
    """Fetch seed pages and follow in-scope links (breadth first). Returns (pages, errors)."""
    pages: list[Page] = []
    errors: list[str] = []
    seen: set[str] = set()
    queue: list[tuple[str, int]] = [(u, 0) for u in seed_urls]
    robots: dict[str, RobotFileParser | None] = {}

    async with httpx.AsyncClient(timeout=25, follow_redirects=True,
                                 headers={"User-Agent": USER_AGENT, "Accept-Language": "en"}) as client:
        async def allowed(url: str) -> bool:
            u = urlparse(url)
            origin = f"{u.scheme}://{u.netloc}"
            if origin not in robots:
                rp = RobotFileParser()
                try:
                    r = await client.get(f"{origin}/robots.txt")
                    rp.parse(r.text.splitlines() if r.status_code == 200 else [])
                except httpx.HTTPError:
                    rp.parse([])
                robots[origin] = rp
            rp = robots[origin]
            return rp.can_fetch(USER_AGENT, url) if rp else True

        while queue and len(pages) < max_pages:
            url, depth = queue.pop(0)
            if url in seen:
                continue
            seen.add(url)
            if not await allowed(url):
                errors.append(f"{url}: disallowed by robots.txt")
                continue
            try:
                resp = await client.get(url)
            except httpx.HTTPError as e:
                errors.append(f"{url}: {type(e).__name__}")
                continue
            finally:
                await asyncio.sleep(DELAY_SECONDS)
            final = urldefrag(str(resp.url))[0]
            if resp.status_code >= 400:
                errors.append(f"{url}: HTTP {resp.status_code}")
                continue
            if "html" not in resp.headers.get("content-type", ""):
                errors.append(f"{url}: not an HTML page")
                continue
            if final != url and final in seen:
                continue
            seen.add(final)
            page = extract(resp.text, final)
            if final.startswith(scope) and len(page.text) >= MIN_PAGE_CHARS:
                pages.append(page)
                if progress:
                    await progress(len(pages))
            if depth < MAX_DEPTH:
                for link in page.links:
                    if link.startswith(scope) and link not in seen:
                        queue.append((link, depth + 1))
                    elif _same_site_short_link(link, scope) and link not in seen:
                        queue.append((link, depth + 1))     # e.g. /articles/123 redirecting into scope
    log.info("Crawl finished: %d pages, %d errors", len(pages), len(errors))
    return pages, errors


def _same_site_short_link(link: str, scope: str) -> bool:
    """Links without a locale segment (https://site/articles/123) that redirect into the scope."""
    lu, su = urlparse(link), urlparse(scope)
    if lu.netloc != su.netloc:
        return False
    first = lu.path.strip("/").split("/")[0] if lu.path.strip("/") else ""
    scope_first = su.path.strip("/").split("/")[0] if su.path.strip("/") else ""
    looks_like_locale = re.fullmatch(r"[a-z]{2}(-[a-z0-9]{2,4})?", first or "") is not None
    return bool(scope_first) and not looks_like_locale and first != scope_first
