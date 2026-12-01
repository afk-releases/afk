-- AFK-1905. No stored question is staged for a sitting any more: each is an
-- Inbox card. A question slide still asking on a deck nobody has sat is taken
-- off it, and its question, still open, is a card from now on, so its asker
-- still hears the answer. Its handed stamp goes with the slide. A held deck
-- keeps its question slides as that sitting's record.
UPDATE deferred_questions SET handed_at = NULL
 WHERE id IN (SELECT s.question_id FROM demo_slides s JOIN demo_decks d ON d.id = s.deck_id
               WHERE s.kind = 'question' AND (s.outcome IS NULL OR s.outcome = 'waiting')
                 AND d.held_at IS NULL AND s.question_id IS NOT NULL);

UPDATE demo_slides SET outcome = 'withdrawn', note = 'its question moved to the Inbox', answered_at = statement_timestamp()
 WHERE kind = 'question' AND (outcome IS NULL OR outcome = 'waiting')
   AND deck_id IN (SELECT id FROM demo_decks WHERE held_at IS NULL);
