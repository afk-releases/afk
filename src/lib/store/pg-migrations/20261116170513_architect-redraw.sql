-- AFK-5354: the architect is told once to bring a drawing into its form, a
-- waiting first draft filed before the form changed or an accepted
-- Architecture whose diagrams still mark edges. When it was last told, so the
-- sweep tells it again only for a later form or a later Accept.
ALTER TABLE architect_state ADD COLUMN redraw_told_at timestamptz(3);
