-- The press judge's record on each line a click op's run shows (AFK-10222,
-- part 4 of the click ops plan, decision 27): `verdict` is 'allowed' or
-- 'refused', what afk's judge, or afk's code before it, said of a press
-- before it ran; `reason` is why; `page_url` and `page_title` are the page
-- the press was on as afk read it. A refused press is a line of its own,
-- with no press made, and its run reads stopped with `stopped` = 'press'.
-- All null on the sign-in's line and on a press from before the judge.
--
-- Expanding: four nullable columns nothing before reads.
ALTER TABLE click_op_presses
  ADD COLUMN verdict    text,
  ADD COLUMN reason     text,
  ADD COLUMN page_url   text,
  ADD COLUMN page_title text;
