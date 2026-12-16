"""Short-TTL, process-level cache for the data-spine JSON artifacts read on page loads.

The Holdings landing page reads the same daily ``market_data/*`` artifacts from S3 many
times over: the holdings request alone fetched fundamentals, technicals (twice — once for
the metrics, once for the technical rating's EOD fallback), the technical ratings, analyst,
sentiment and security performance, and the watchlist and valuation-medians requests
streamed beside it fetched most of them again — 18 GetObjects per page, each building a
fresh boto3 client and re-parsing the JSON on the single API worker. Nothing about the
artifacts changes at that rate: all but the technical ratings are written once a day, the
ratings every few minutes.

So the module readers' default (S3) path goes through :func:`read_json`, which serves a
parsed artifact for ``TTL_S`` seconds per ``(bucket, key)``. Only a successful read is
kept: a failed read returns ``None`` exactly as before and the next call retries, so a
transient S3 error can never pin a page to "unavailable". The cached dict is shared —
consumers parse it into their own snapshot types and never mutate it. The ``reader=``
injection seams bypass this module entirely, as they always did.

A read also names the object it came from (metron-ops-I373): :func:`read_artifact`
returns the parsed artifact together with its :class:`InputSource` — the ``s3://``
location and the ``VersionId`` / ``ETag`` S3 reported — and a cache hit returns the
identity of the bytes it actually serves, never the key's current version.

``intraday/latest.json`` keeps its own 30-second cache in ``market_snapshot`` (it is
written every ~5 minutes and judged for staleness per call).
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from collections.abc import Callable
from typing import Any, cast

from portfolio_analytics.prices.source import InputSource, s3_input_source

logger = logging.getLogger(__name__)

#: How long a successfully read artifact is served from memory. Well under the fastest
#: producer cadence that goes through here (the intraday technical ratings, ~5 minutes).
TTL_S = 60.0

_lock = threading.Lock()
#: A parsed artifact: a JSON object whose values are untyped until a reader admits them.
JsonObject = dict[str, Any]  # pyright: ignore[reportExplicitAny]  # raw JSON value: untyped at this boundary

#: An injectable no-arg artifact reader: the test seam every ``load_*`` reader takes.
ArtifactReader = Callable[[], JsonObject | None]

_cache: dict[tuple[str, str], tuple[float, JsonObject, InputSource]] = {}


def _default_bucket() -> str:
    return os.environ.get("MARKET_DATA_BUCKET", "alpha-engine-research")


def _s3_object(bucket: str, key: str) -> JsonObject:
    """The raw ``get_object`` response — the only place boto3 is touched.

    Kept as a function of its own so the untyped boto3 surface is confined to one body.
    It is called from inside the caller's guard: the client constructor is part of the
    read (see :func:`_fetch`).
    """
    import boto3  # pyright: ignore[reportMissingTypeStubs]  # boto3 ships no type stubs

    client = boto3.client("s3")  # pyright: ignore[reportUnknownMemberType,reportUnknownVariableType]  # boto3 carries no types here
    return cast("JsonObject", client.get_object(Bucket=bucket, Key=key))  # pyright: ignore[reportUnknownMemberType]  # boto3 carries no types here


def _fetch(bucket: str, key: str) -> tuple[JsonObject, InputSource] | None:
    """One S3 read of ``bucket/key`` — the only place an S3 failure may arrive.

    Every ``load_*`` reader funnels through :func:`read_json` into here, so an exception
    escaping this function is not a degraded section of a page: it is a request that
    500s. Client construction was the leak. It used to sit outside this ``try``, and
    ``boto3.client`` raises from the constructor when no credentials resolve, so a
    credential problem on the box took the whole page down instead of degrading it. The
    body read had the mirror-image hole: ``json.loads`` was the only thing expected to
    be fragile, so an empty body — or an S3 error document written at the artifact key —
    raised ``AttributeError`` / ``JSONDecodeError`` straight out of a read nothing was
    guarding.

    The module docstring already states the contract: "a failed read returns ``None``
    exactly as before and the next call retries". So the entire read, client
    construction and body included, is inside the guard. Nothing is swallowed silently —
    the failure is logged and the consumer's existing "unavailable" path runs.
    """
    try:
        obj = _s3_object(bucket, key)
        art: object = json.loads(obj["Body"].read())
    except Exception as e:  # fail-soft: every consumer degrades to "unavailable", never breaks a page
        logger.warning("data-spine read failed %s: %s", key, e)
        return None
    if art is None:
        return None
    # Not narrowed to a dict here: a non-object payload is refused by the reader's admit_schema.
    return cast("JsonObject", art), s3_input_source(bucket, key, obj, art)


def read_artifact(key: str, *, bucket: str | None = None) -> tuple[JsonObject | None, InputSource | None]:
    """The parsed artifact at ``s3://bucket/key`` and the object version it was read from,
    or ``(None, None)`` on read failure. Served from memory for ``TTL_S`` seconds after a
    successful read; a cache hit carries the lineage of the read that filled it."""
    ck = (bucket or _default_bucket(), key)
    with _lock:
        hit = _cache.get(ck)
        if hit is not None and time.monotonic() - hit[0] < TTL_S:
            return hit[1], hit[2]
    got = _fetch(*ck)  # outside the lock: reads of different keys never queue behind each other
    if got is None:
        return None, None
    art, source = got
    with _lock:
        _cache[ck] = (time.monotonic(), art, source)
    return art, source


def read_json(key: str, *, bucket: str | None = None) -> JsonObject | None:
    """The parsed artifact at ``s3://bucket/key`` (or ``None`` on read failure), served
    from memory for ``TTL_S`` seconds after a successful read."""
    return read_artifact(key, bucket=bucket)[0]


def clear() -> None:
    """Drop every cached artifact — for tests."""
    with _lock:
        _cache.clear()
