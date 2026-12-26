/** Deliberately empty on a legacy database. Populate only from verified writer operations or an approved plan. */
export const SHARED_IDENTITY_DDL = `
CREATE TABLE IF NOT EXISTS shared_asset_identities (
 source_drama_id TEXT NOT NULL, kind TEXT NOT NULL, canonical_asset_id TEXT NOT NULL,
 source_project_id TEXT NOT NULL, source_node_id TEXT NOT NULL, identity_revision INTEGER NOT NULL DEFAULT 1 CHECK(identity_revision > 0),
 source_revision INTEGER NOT NULL DEFAULT 1 CHECK(source_revision > 0),
 state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','retired')), evidence TEXT NOT NULL,
 PRIMARY KEY(source_drama_id,kind,canonical_asset_id), UNIQUE(source_project_id,source_node_id)
);
CREATE TABLE IF NOT EXISTS shared_asset_aliases (
 source_drama_id TEXT NOT NULL, kind TEXT NOT NULL, alias_type TEXT NOT NULL CHECK(alias_type IN ('asset','node')),
 alias_project_id TEXT NOT NULL, alias_id TEXT NOT NULL, canonical_asset_id TEXT NOT NULL, evidence TEXT NOT NULL,
 CHECK((alias_type='asset' AND alias_project_id='' AND alias_id<>canonical_asset_id) OR (alias_type='node' AND alias_project_id<>'')),
 PRIMARY KEY(source_drama_id,kind,alias_type,alias_project_id,alias_id),
 FOREIGN KEY(source_drama_id,kind,canonical_asset_id) REFERENCES shared_asset_identities(source_drama_id,kind,canonical_asset_id)
);
CREATE TABLE IF NOT EXISTS shared_asset_entity_links (
 source_drama_id TEXT NOT NULL, kind TEXT NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, entity_id TEXT NOT NULL,
 role TEXT NOT NULL, slot TEXT NOT NULL, canonical_asset_id TEXT NOT NULL, evidence TEXT NOT NULL,
 PRIMARY KEY(source_drama_id,kind,owner_kind,owner_id,entity_id,role,slot),
 FOREIGN KEY(source_drama_id,kind,canonical_asset_id) REFERENCES shared_asset_identities(source_drama_id,kind,canonical_asset_id)
);
CREATE TRIGGER IF NOT EXISTS shared_alias_must_be_flat BEFORE INSERT ON shared_asset_aliases
 WHEN (NEW.alias_type='asset' AND EXISTS (SELECT 1 FROM shared_asset_identities i WHERE i.source_drama_id=NEW.source_drama_id AND i.kind=NEW.kind AND i.canonical_asset_id=NEW.alias_id))
 OR (NEW.alias_type='node' AND (NOT EXISTS (SELECT 1 FROM shared_asset_identities i WHERE i.source_drama_id=NEW.source_drama_id AND i.kind=NEW.kind AND i.canonical_asset_id=NEW.canonical_asset_id AND i.source_project_id=NEW.alias_project_id)
 OR EXISTS (SELECT 1 FROM shared_asset_identities i WHERE i.source_project_id=NEW.alias_project_id AND i.source_node_id=NEW.alias_id)))
 BEGIN SELECT RAISE(ABORT,'SHARED_SOURCE_ALIAS_COLLISION'); END;
CREATE TRIGGER IF NOT EXISTS shared_identity_must_be_canonical BEFORE INSERT ON shared_asset_identities
 WHEN EXISTS(SELECT 1 FROM shared_asset_aliases a WHERE a.source_drama_id=NEW.source_drama_id AND a.kind=NEW.kind AND
 ((a.alias_type='asset' AND a.alias_id=NEW.canonical_asset_id) OR (a.alias_type='node' AND a.alias_project_id=NEW.source_project_id AND a.alias_id=NEW.source_node_id)))
 BEGIN SELECT RAISE(ABORT,'SHARED_SOURCE_ALIAS_COLLISION'); END;
CREATE TRIGGER IF NOT EXISTS shared_alias_is_immutable BEFORE UPDATE ON shared_asset_aliases
 BEGIN SELECT RAISE(ABORT,'SHARED_SOURCE_ALIAS_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS shared_identity_key_is_immutable BEFORE UPDATE OF source_drama_id,kind,canonical_asset_id,source_project_id,source_node_id ON shared_asset_identities
 BEGIN SELECT RAISE(ABORT,'SHARED_SOURCE_IDENTITY_IMMUTABLE'); END;
`;
