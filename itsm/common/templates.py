"""Service request templates: the schema shared by the request service and the AI assistant.

A template is a form: a name, a category and an ordered list of fields. Requests raised
from a template store the answers together with the field labels, so old requests still
read correctly after a template changes.
"""
import re
from datetime import date
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator, model_validator

FIELD_TYPES = ("text", "textarea", "select", "number", "date", "checkbox", "email")
CATEGORIES = ("network", "security", "access", "hardware", "software", "other")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


class TemplateField(BaseModel):
    key: str = Field(pattern=r"^[a-z][a-z0-9_]{0,39}$", description="snake_case identifier")
    label: str = Field(min_length=1, max_length=80)
    type: Literal[FIELD_TYPES]  # type: ignore[valid-type]
    required: bool = False
    options: list[str] = Field(default_factory=list, max_length=30)
    help: str = Field(default="", max_length=200)
    placeholder: str = Field(default="", max_length=120)

    @model_validator(mode="after")
    def check_options(self):
        if self.type == "select":
            opts = [o.strip() for o in self.options if o and o.strip()]
            if len(opts) < 2:
                raise ValueError(f"field '{self.key}': a select needs at least 2 options")
            if len(set(opts)) != len(opts):
                raise ValueError(f"field '{self.key}': options must be unique")
            if any(len(o) > 80 for o in opts):
                raise ValueError(f"field '{self.key}': options must be at most 80 characters")
            self.options = opts
        else:
            self.options = []
        return self


class TemplateSpec(BaseModel):
    key: str = Field(pattern=r"^[a-z][a-z0-9-]{1,47}$", description="kebab-case identifier")
    name: str = Field(min_length=3, max_length=80)
    description: str = Field(default="", max_length=300)
    category: Literal[CATEGORIES] = "other"  # type: ignore[valid-type]
    fields: list[TemplateField] = Field(min_length=1, max_length=25)

    @field_validator("fields")
    @classmethod
    def unique_keys(cls, fields):
        keys = [f.key for f in fields]
        dupes = sorted({k for k in keys if keys.count(k) > 1})
        if dupes:
            raise ValueError(f"duplicate field keys: {', '.join(dupes)}")
        return fields


def validate_answers(fields: list[dict], answers: dict[str, Any]) -> tuple[list[dict], list[str]]:
    """Check answers against template fields. Returns ([{key, label, type, value}], errors)."""
    out, errors = [], []
    for f in fields:
        raw = answers.get(f["key"])
        if isinstance(raw, str):
            raw = raw.strip()
        empty = raw is None or raw == "" or (f["type"] == "checkbox" and raw in (False, "false"))
        if empty:
            if f.get("required") and f["type"] != "checkbox":
                errors.append(f"{f['label']} is required")
                continue
            if f.get("required") and f["type"] == "checkbox":
                errors.append(f"{f['label']} must be ticked")
                continue
        value: Any = raw
        try:
            if empty:
                value = False if f["type"] == "checkbox" else None
            elif f["type"] == "select":
                if raw not in f["options"]:
                    raise ValueError(f"must be one of: {', '.join(f['options'])}")
            elif f["type"] == "number":
                value = float(raw)
                value = int(value) if value.is_integer() else value
            elif f["type"] == "date":
                value = date.fromisoformat(str(raw)).isoformat()
            elif f["type"] == "checkbox":
                value = raw in (True, "true", "on", "1", 1)
            elif f["type"] == "email":
                if not EMAIL_RE.match(str(raw)):
                    raise ValueError("is not a valid email address")
            else:
                limit = 5000 if f["type"] == "textarea" else 1000
                value = str(raw)
                if len(value) > limit:
                    raise ValueError(f"must be at most {limit} characters")
        except (TypeError, ValueError) as e:
            msg = str(e) if str(e).startswith(("must", "is ")) else "has an invalid value"
            errors.append(f"{f['label']} {msg}")
            continue
        out.append({"key": f["key"], "label": f["label"], "type": f["type"], "value": value})
    return out, errors


def _f(key, label, type_, required=False, options=None, help_="", placeholder=""):
    return {"key": key, "label": label, "type": type_, "required": required,
            "options": options or [], "help": help_, "placeholder": placeholder}


JUSTIFICATION = _f("justification", "Business justification", "textarea", True,
                   help_="Why is this needed, and for how long?")

SEED_TEMPLATES = [
    {"key": "firewall-rule", "name": "Firewall rule", "category": "security",
     "description": "Open traffic between two systems.",
     "fields": [
         _f("source", "Source", "text", True, placeholder="hostname or CIDR, e.g. 10.20.0.0/24"),
         _f("destination", "Destination", "text", True, placeholder="hostname or CIDR"),
         _f("protocol", "Protocol", "select", True, ["TCP", "UDP", "ICMP", "Any"]),
         _f("ports", "Port(s)", "text", False, placeholder="e.g. 443, 8080-8090"),
         _f("duration", "Needed for", "select", True, ["30 days", "90 days", "6 months", "Permanent"]),
         JUSTIFICATION]},
    {"key": "vpn-access", "name": "VPN access", "category": "access",
     "description": "Remote access to the corporate network.",
     "fields": [
         _f("access_profile", "Access profile", "select", True, ["Standard", "Developer", "Administrator"]),
         _f("start_date", "Start date", "date", True),
         _f("end_date", "End date", "date", False, help_="Leave empty for ongoing access"),
         JUSTIFICATION]},
    {"key": "network-port", "name": "Network port / cabling", "category": "network",
     "description": "Activate a wall port or run new cabling.",
     "fields": [
         _f("location", "Building, floor and room", "text", True),
         _f("outlet", "Outlet / port ID", "text", False, placeholder="label on the wall socket"),
         _f("device_type", "Device type", "select", True, ["Desktop", "Printer", "Access point", "IoT / other"]),
         _f("vlan", "VLAN (if known)", "text")]},
    {"key": "wifi-access", "name": "Wi-Fi access", "category": "access",
     "description": "Connect a device or a guest to Wi-Fi.",
     "fields": [
         _f("network", "Network", "select", True, ["Corporate", "Guest", "IoT"]),
         _f("device_mac", "Device MAC address", "text", False, placeholder="AA:BB:CC:DD:EE:FF"),
         _f("duration", "Needed for", "select", True, ["1 day", "1 week", "1 month", "Ongoing"])]},
    {"key": "dns-record", "name": "DNS record", "category": "network",
     "description": "Create or change an internal DNS record.",
     "fields": [
         _f("record_type", "Record type", "select", True, ["A", "AAAA", "CNAME", "TXT"]),
         _f("name", "Name", "text", True, placeholder="app.internal.example"),
         _f("value", "Value", "text", True),
         _f("ttl", "TTL (seconds)", "number", False, placeholder="3600")]},
    {"key": "new-vlan", "name": "New VLAN / subnet", "category": "network",
     "description": "A new network segment.",
     "fields": [
         _f("site", "Site", "text", True),
         _f("size", "Subnet size", "select", True, ["/28 (14 hosts)", "/26 (62 hosts)", "/24 (254 hosts)", "/22 (1022 hosts)"]),
         _f("purpose", "Purpose", "textarea", True)]},
    {"key": "other", "name": "Something else", "category": "other",
     "description": "Anything not covered by another form.",
     "fields": [_f("details", "What do you need?", "textarea", True), JUSTIFICATION]},
]
