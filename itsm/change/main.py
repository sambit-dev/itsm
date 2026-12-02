"""Change service: a planned change to network or systems."""
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, model_validator

from itsm.common.tickets import TicketKind, build_ticket_service


class ChangeDetails(BaseModel):
    change_type: Literal["standard", "normal", "emergency"] = "normal"
    risk: Literal["low", "medium", "high"] = "medium"
    affected_ci: str = Field(default="", max_length=200)
    implementation_plan: str = Field(default="", max_length=5000)
    rollback_plan: str = Field(default="", max_length=5000)
    planned_start: datetime | None = None
    planned_end: datetime | None = None

    @model_validator(mode="after")
    def window_is_ordered(self):
        if self.planned_start and self.planned_end and self.planned_end <= self.planned_start:
            raise ValueError("planned_end must be after planned_start")
        return self


def change_priority(d: ChangeDetails) -> str:
    if d.change_type == "emergency":
        return "P1"
    return {"high": "P2", "medium": "P3", "low": "P4"}[d.risk]


app = build_ticket_service(TicketKind(
    name="change", prefix="CHG", label="Change", details_model=ChangeDetails, priority=change_priority,
))
