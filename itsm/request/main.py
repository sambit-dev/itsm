"""Service request service: the user needs something provided."""
from datetime import date
from typing import Literal

from pydantic import BaseModel, Field

from itsm.common.tickets import TicketKind, build_ticket_service


class RequestDetails(BaseModel):
    item: Literal["firewall_rule", "vpn_access", "network_port", "wifi_access",
                  "dns_record", "new_vlan", "other"] = "other"
    justification: str = Field(default="", max_length=2000)
    needed_by: date | None = None
    urgency: Literal["low", "medium", "high"] = "medium"


app = build_ticket_service(TicketKind(
    name="request", prefix="REQ", label="Request", details_model=RequestDetails,
    priority=lambda d: {"high": "P2", "medium": "P3", "low": "P4"}[d.urgency],
))
