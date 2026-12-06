"""Client-side Pydantic argument validation with compact ToolArgumentError."""

from __future__ import annotations

import functools
import inspect
from typing import Any, Callable, TypeVar

from pydantic import BaseModel, ConfigDict, ValidationError

F = TypeVar("F", bound=Callable[..., Any])


class StrictArgsModel(BaseModel):
    """Base Pydantic model forbidding unknown keyword arguments."""

    model_config = ConfigDict(extra="forbid", arbitrary_types_allowed=True)


class ToolArgumentError(ValueError):
    """Compact validation error raised before crossing the host RPC boundary."""

    def __init__(self, signature: str, issue: str, example: str) -> None:
        self.signature = signature
        self.issue = issue
        self.example = example
        message = (
            f"ToolArgumentError: {issue}\n"
            f"  Signature: {signature}\n"
            f"  Example:   {example}"
        )
        super().__init__(message)

    def format_compact(self) -> str:
        return str(self)


def _format_validation_error(exc: ValidationError) -> str:
    parts: list[str] = []
    for err in exc.errors():
        loc = ".".join(str(p) for p in err.get("loc", ())) or "<args>"
        msg = err.get("msg", "invalid value")
        parts.append(f"{loc}: {msg}")
    return "; ".join(parts) if parts else "invalid arguments"


def validate_tool_args(
    schema: type[BaseModel],
    signature: str,
    example: str,
) -> Callable[[F], F]:
    """Decorator validating positional and keyword arguments against `schema`."""

    def decorator(fn: F) -> F:
        sig = inspect.signature(fn)
        is_coro = inspect.iscoroutinefunction(fn)

        def _bind_and_validate(args: tuple[Any, ...], kwargs: dict[str, Any]) -> tuple[bool, Any, dict[str, Any]]:
            params = list(sig.parameters.values())
            is_method = bool(params and params[0].name == "self")
            bound_args = args[1:] if is_method else args
            bind_sig = sig.replace(parameters=params[1:]) if is_method else sig
            try:
                bound = bind_sig.bind(*bound_args, **kwargs)
                bound.apply_defaults()
            except TypeError as exc:
                raise ToolArgumentError(
                    signature=signature,
                    issue=str(exc),
                    example=example,
                ) from None

            try:
                validated = schema.model_validate(dict(bound.arguments))
            except ValidationError as exc:
                raise ToolArgumentError(
                    signature=signature,
                    issue=_format_validation_error(exc),
                    example=example,
                ) from None

            validated_kwargs = {
                name: getattr(validated, name)
                for name in bound.arguments
                if hasattr(validated, name)
            }
            return is_method, (args[0] if is_method else None), validated_kwargs

        @functools.wraps(fn)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            is_method, self_obj, validated_kwargs = _bind_and_validate(args, kwargs)
            if is_coro:
                async def _invoke() -> Any:
                    if is_method:
                        return await fn(self_obj, **validated_kwargs)
                    return await fn(**validated_kwargs)

                return _invoke()
            if is_method:
                return fn(self_obj, **validated_kwargs)
            return fn(**validated_kwargs)

        return wrapper  # type: ignore[return-value]

    return decorator
