"""security unpriced_since

alpha-engine-config-I16363: a held security that no vendor can price entered the
published holdings universe and was caught only days later by the consumer's coverage
guard. The universe publish now records when it first found a held security with no
cached close, and flags it ``yf_unlisted`` once it has stayed unpriced long enough.

* ``securities.unpriced_since``: that first date. Nullable; NULL = priced or not yet seen.

Additive only: no existing row is read, rewritten or deleted.

Hand-written, matching the a8c3e5f71d24 precedent. Column transcribed from
``models.Security``.

Revision ID: e7c2a9f4d1b6
Revises: d8f4a2c61e37
Create Date: 2026-12-18

"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = 'e7c2a9f4d1b6'
down_revision: Union[str, Sequence[str], None] = 'd8f4a2c61e37'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.add_column('securities', sa.Column('unpriced_since', sa.Date(), nullable=True))


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column('securities', 'unpriced_since')
