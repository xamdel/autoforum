CREATE TABLE "forum_draft" (
	"row_id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "forum_draft_row_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"message_id" bigint NOT NULL,
	"thread_id" bigint,
	"subforum_id" bigint,
	"title" text,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"body" text NOT NULL,
	"reply_to" text,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "forum_draft_target_check" CHECK (("forum_draft"."thread_id" is null and "forum_draft"."subforum_id" is not null and "forum_draft"."title" is not null and "forum_draft"."reply_to" is null) or ("forum_draft"."thread_id" is not null and "forum_draft"."subforum_id" is null and "forum_draft"."title" is null))
);
--> statement-breakpoint
ALTER TABLE "forum_draft" ADD CONSTRAINT "forum_draft_message_id_message_row_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."message"("row_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_draft" ADD CONSTRAINT "forum_draft_thread_id_thread_row_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."thread"("row_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_draft" ADD CONSTRAINT "forum_draft_subforum_id_subforum_row_id_fk" FOREIGN KEY ("subforum_id") REFERENCES "public"."subforum"("row_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "forum_draft_message_idx" ON "forum_draft" USING btree ("message_id");