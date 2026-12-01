-- AFK-6683: removing a delivery target left its proposal, so read_proposals
-- went on listing one for a target the product no longer has (afk's
-- fixture-cell-fence, removed on 11 Nov 2026). Removal now takes the proposal
-- with it and a proposal is written only while its target stands; this clears
-- the orphans already standing, matched by product and name, since target
-- names repeat across products.
--
-- It deletes values only: the release before reads a product's proposals
-- and finds fewer, every one for a target it can still read.
DELETE FROM delivery_proposals p
 WHERE NOT EXISTS (SELECT 1 FROM delivery_targets t WHERE t.product_id = p.product_id AND t.name = p.target);
