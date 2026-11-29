"""Validated inputs for exploratory synthetic workloads."""

from pydantic import BaseModel, ConfigDict, Field


class GeneratorSettings(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    intensity: float = Field(1, ge=0.25, le=2)
    daily_seasonality: float = Field(1, ge=0, le=2)
    weekly_seasonality: float = Field(1, ge=0, le=2)
    burst_probability: float = Field(0.01, ge=0, le=0.10)
    burst_magnitude: float = Field(2.5, ge=0, le=5)
    burst_duration: int = Field(4, ge=1, le=12)
    variability: float = Field(1, ge=0, le=2)
    trend: float = Field(0, ge=-0.5, le=1)
    hard_service_fraction: float = Field(0.30, ge=0, le=1)
    memory_pressure: float = Field(1, ge=0.25, le=2)
