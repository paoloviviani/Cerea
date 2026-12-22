"""One local user, one key and one free model in the trial's Pystino.

Runs at every start and changes only what differs, so a new model choice takes effect.
"""

import asyncio
import os
from pathlib import Path

from gateway.capabilities import load_defaults, new_group_flags
from gateway.config import get_settings
from gateway.db import create_engine, create_session_factory
from gateway.models import (
    ApiKey, Group, GroupModelAccess, GroupSource, Membership, MembershipRole,
    MembershipSource, ModelDef, Provider, User,
)
from gateway.secrets import SecretBox, hint_for
from gateway.security import generate_api_key
from sqlalchemy import select


async def main() -> None:
    env = os.environ
    key_file = Path(env["TRIAL_KEY_FILE"])
    settings = get_settings()
    engine = create_engine(settings)
    async with create_session_factory(engine)() as db:

        async def one(query):
            return (await db.execute(query)).unique().scalar_one_or_none()

        group = await one(select(Group).where(Group.name == "local"))
        if group is None:
            group = Group(name="local", description="Local trial", source=GroupSource.MANUAL,
                          **new_group_flags(await load_defaults(db, settings)))
            db.add(group)
        provider = await one(select(Provider).where(Provider.name == "local"))
        if provider is None:
            provider = Provider(name="local", base_url="")
            db.add(provider)
        provider.base_url = env["TRIAL_MODEL_URL"]
        provider.plugin = "llamacpp"
        provider.api_key_encrypted = SecretBox(settings.secret_key_list()).encrypt(env["TRIAL_MODEL_KEY"])
        provider.api_key_hint = hint_for(env["TRIAL_MODEL_KEY"])
        await db.flush()

        model = await one(select(ModelDef).where(ModelDef.name == "local-model"))
        if model is None:
            model = ModelDef(name="local-model", upstream_model="local-model", provider_id=provider.id)
            db.add(model)
            await db.flush()
            db.add(GroupModelAccess(group_id=group.id, model_id=model.id))
        model.display_name = env["TRIAL_MODEL_NAME"]
        model.context_window = int(env["TRIAL_CONTEXT"])
        model.supported_features = ["tools"]

        user = await one(select(User).where(User.issuer == "local", User.subject == "local"))
        if user is None:
            user = User(issuer="local", subject="local", email="local@localhost.localdomain",
                        display_name="Local user", is_admin=True, default_billing_group_id=group.id)
            db.add(user)
            await db.flush()
            db.add(Membership(user_id=user.id, group_id=group.id, role=MembershipRole.ADMIN,
                              source=MembershipSource.MANUAL))
        if not key_file.exists():
            key = generate_api_key(environment_prefix=settings.api_key_prefix)
            db.add(ApiKey(user_id=user.id, prefix=key.prefix, key_hash=key.key_hash,
                          name="Local trial", billing_group_id=group.id))
            await db.commit()
            with os.fdopen(os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as out:
                out.write(key.secret)
        await db.commit()
    await engine.dispose()


asyncio.run(main())
