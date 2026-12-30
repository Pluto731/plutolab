"""Allow DeepSeek Flash alongside the existing OpenAI Agent model."""

from alembic import op

revision = "0027"
down_revision = "0026"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.drop_constraint(op.f("ck_agents_model_catalog"), "agents", type_="check")
    op.create_check_constraint(
        op.f("ck_agents_model_catalog"),
        "agents",
        "(provider = 'openai' AND model = 'gpt-4o-mini') OR "
        "(provider = 'deepseek' AND model = 'deepseek-flash')",
    )


def downgrade() -> None:
    # PostgreSQL validates existing rows and rolls back the migration if DeepSeek is in use.
    op.drop_constraint(op.f("ck_agents_model_catalog"), "agents", type_="check")
    op.create_check_constraint(
        op.f("ck_agents_model_catalog"),
        "agents",
        "provider = 'openai' AND model = 'gpt-4o-mini'",
    )
