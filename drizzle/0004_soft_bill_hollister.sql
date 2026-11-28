CREATE TABLE "research_objective" (
	"row_id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "research_objective_row_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"local_id" bigint NOT NULL,
	"label" text,
	"body" text NOT NULL,
	"created_by_user_id" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "research_objective_body_check" CHECK (length(trim("research_objective"."body")) > 0)
);
--> statement-breakpoint
ALTER TABLE "discourse_object" DROP CONSTRAINT "discourse_object_relation_type_check";--> statement-breakpoint
ALTER TABLE "discourse_object" DROP CONSTRAINT "discourse_object_shape_check";--> statement-breakpoint
ALTER TABLE "research_objective" ADD CONSTRAINT "research_objective_project_id_project_row_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("row_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_objective" ADD CONSTRAINT "research_objective_created_by_user_id_forum_user_row_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."forum_user"("row_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "research_objective_project_local_unique" ON "research_objective" USING btree ("project_id","local_id");--> statement-breakpoint
CREATE INDEX "research_objective_project_created_idx" ON "research_objective" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "research_objective_search_idx" ON "research_objective" USING gin (to_tsvector('english', coalesce("label", '') || ' ' || "body"));--> statement-breakpoint
ALTER TABLE "discourse_object" ADD CONSTRAINT "discourse_object_relation_type_check" CHECK ("discourse_object"."relation_type" is null or "discourse_object"."relation_type" in ('supports', 'opposes', 'tests', 'implements', 'advances'));--> statement-breakpoint
ALTER TABLE "discourse_object" ADD CONSTRAINT "discourse_object_shape_check" CHECK (
    ("discourse_object"."kind" = 'relation'
      and "discourse_object"."relation_type" is not null
      and "discourse_object"."subjects" is not null
      and "discourse_object"."objects" is not null
      and cardinality("discourse_object"."subjects") > 0
      and cardinality("discourse_object"."objects") > 0
      and ("discourse_object"."relation_type" <> 'advances' or ("discourse_object"."body" is not null and length(trim("discourse_object"."body")) > 0)))
    or
    ("discourse_object"."kind" <> 'relation'
      and "discourse_object"."relation_type" is null
      and "discourse_object"."subjects" is null
      and "discourse_object"."objects" is null
      and "discourse_object"."body" is not null
      and length(trim("discourse_object"."body")) > 0));