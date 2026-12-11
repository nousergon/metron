"""Allow historical synthesized closes without known proceeds.

Revision ID: add_synthesized_lot_proceeds
Revises: d8f4a2c61e37
"""

import sqlalchemy as sa
from alembic import op

revision: str = "add_synthesized_lot_proceeds"
down_revision: str = "d8f4a2c61e37"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("realized_lots") as batch:
        batch.alter_column("proceeds", existing_type=sa.Numeric(28, 10), nullable=True)


def downgrade() -> None:
    unknown = op.get_bind().execute(
        sa.text("SELECT count(*) FROM realized_lots WHERE proceeds IS NULL")
    ).scalar()
    if unknown:
        raise RuntimeError("Cannot restore required proceeds while unknown-proceeds lots exist")
    with op.batch_alter_table("realized_lots") as batch:
        batch.alter_column("proceeds", existing_type=sa.Numeric(28, 10), nullable=False)
