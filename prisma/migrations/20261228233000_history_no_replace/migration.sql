-- History is append-only (R9). INSERT OR REPLACE deletes the old row without firing the delete trigger.
CREATE TRIGGER "History_no_replace" BEFORE INSERT ON "History"
WHEN EXISTS (SELECT 1 FROM "History" WHERE "id" = NEW."id")
BEGIN
    SELECT RAISE(ABORT, 'History is append-only');
END;
