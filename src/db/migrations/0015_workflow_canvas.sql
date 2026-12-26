ALTER TABLE "statuses" ADD COLUMN "canvas_x" integer;--> statement-breakpoint
ALTER TABLE "statuses" ADD COLUMN "canvas_y" integer;--> statement-breakpoint
ALTER TABLE "workflow_transitions" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "statuses" ADD CONSTRAINT "statuses_canvas" CHECK ((canvas_x is null) = (canvas_y is null));