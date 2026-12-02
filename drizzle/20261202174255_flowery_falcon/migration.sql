ALTER TABLE "platform"."tenants" ALTER COLUMN "hybrid_search" SET DEFAULT true;--> statement-breakpoint
-- 列原来默认关：现有租户统一改为开（#1534）；之后要关由运营者在租户页切换
UPDATE "platform"."tenants" SET "hybrid_search" = true;