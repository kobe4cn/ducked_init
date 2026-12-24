CREATE TABLE "platform"."knowledge_concepts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"tenant_id" uuid NOT NULL,
	"concept_id" uuid NOT NULL,
	"name" text NOT NULL,
	"definition" text,
	"related_ids" jsonb DEFAULT '[]' NOT NULL,
	"based_on" jsonb DEFAULT '[]' NOT NULL,
	"created_by_email" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	"retired_by_email" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_concepts_active_name_uq" ON "platform"."knowledge_concepts" ("tenant_id",lower("name")) WHERE retired_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_concepts_active_concept_uq" ON "platform"."knowledge_concepts" ("tenant_id","concept_id") WHERE retired_at is null;--> statement-breakpoint
ALTER TABLE "platform"."knowledge_concepts" ADD CONSTRAINT "knowledge_concepts_tenant_id_tenants_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "platform"."tenants"("id") ON DELETE CASCADE;