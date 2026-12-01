-- AFK-3739. The demo environment's last columns go. Since 6cba01c (AFK-1869)
-- no code reads or writes environments.deck_id, demo_decks.build or
-- products.demo_hold_instruction, nor makes an environment named demo.
-- Every place serving a store, the hub's delivery and staging's included,
-- runs past 6cba01c, so the columns are dropped and the name CHECK narrows
-- to integration or a do- name, the only names this release declares.
-- contracts: 20261114103846 the releases since 6cba01c neither read nor write these columns, nor write a demo row

-- A demo row left anywhere is a leftover the release before's undeclared
-- sweep would have torn down; none is left on the hub's store.
DELETE FROM environments WHERE name = 'demo';

ALTER TABLE environments DROP CONSTRAINT environments_name_check;
ALTER TABLE environments ADD CONSTRAINT environments_name_check CHECK (name = 'integration' OR name LIKE 'do-%');

ALTER TABLE environments DROP COLUMN deck_id;
ALTER TABLE demo_decks DROP COLUMN build;
ALTER TABLE products DROP COLUMN demo_hold_instruction;
