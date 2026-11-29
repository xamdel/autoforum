CREATE TABLE "objective_draft" (
	"row_id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "objective_draft_row_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"message_id" bigint NOT NULL,
	"label" text,
	"body" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "objective_draft_body_check" CHECK (length(trim("objective_draft"."body")) > 0)
);
--> statement-breakpoint
ALTER TABLE "objective_draft" ADD CONSTRAINT "objective_draft_message_id_message_row_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."message"("row_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "objective_draft_message_idx" ON "objective_draft" USING btree ("message_id");