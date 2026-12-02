"""Incident service: something is broken or degraded."""
from typing import Literal

from pydantic import BaseModel, Field

from itsm.common.tickets import TicketKind, build_ticket_service


class IncidentDetails(BaseModel):
    category: Literal["network", "access", "security", "hardware", "software", "other"] = "network"
    affected_service: str = Field(default="", max_length=200)
    impact: Literal[1, 2, 3] = 3    # 1 = organisation-wide, 2 = a team, 3 = one person
    urgency: Literal[1, 2, 3] = 3   # 1 = work stopped, 2 = degraded, 3 = can wait


# ITIL-style impact x urgency matrix.
PRIORITY = {(1, 1): "P1", (1, 2): "P2", (2, 1): "P2", (1, 3): "P3", (2, 2): "P3", (3, 1): "P3",
            (2, 3): "P4", (3, 2): "P4", (3, 3): "P4"}

app = build_ticket_service(TicketKind(
    name="incident", prefix="INC", label="Incident", details_model=IncidentDetails,
    priority=lambda d: PRIORITY[(d.impact, d.urgency)],
))
