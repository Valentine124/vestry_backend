CREATE TYPE "ExpenseBatchStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'PAID');

CREATE TABLE "ExpenseBatch" (
    "id" TEXT NOT NULL,
    "parishId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "status" "ExpenseBatchStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExpenseBatch_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ExpenseBatchApproval" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "approverId" TEXT NOT NULL,
    "role" "ApproverRole" NOT NULL,
    "decision" "ApprovalDecision" NOT NULL,
    "actedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExpenseBatchApproval_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "Expense" ADD COLUMN "batchId" TEXT;

CREATE UNIQUE INDEX "ExpenseBatch_id_parishId_key" ON "ExpenseBatch"("id", "parishId");
CREATE INDEX "ExpenseBatch_parishId_status_createdAt_idx" ON "ExpenseBatch"("parishId", "status", "createdAt");
CREATE INDEX "ExpenseBatch_createdById_createdAt_idx" ON "ExpenseBatch"("createdById", "createdAt");
CREATE UNIQUE INDEX "ExpenseBatchApproval_batchId_role_key" ON "ExpenseBatchApproval"("batchId", "role");
CREATE INDEX "ExpenseBatchApproval_approverId_actedAt_idx" ON "ExpenseBatchApproval"("approverId", "actedAt");
CREATE INDEX "Expense_batchId_expenseDate_idx" ON "Expense"("batchId", "expenseDate");

ALTER TABLE "ExpenseBatch" ADD CONSTRAINT "ExpenseBatch_parishId_fkey"
  FOREIGN KEY ("parishId") REFERENCES "Parish"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ExpenseBatch" ADD CONSTRAINT "ExpenseBatch_createdById_fkey"
  FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ExpenseBatchApproval" ADD CONSTRAINT "ExpenseBatchApproval_batchId_fkey"
  FOREIGN KEY ("batchId") REFERENCES "ExpenseBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ExpenseBatchApproval" ADD CONSTRAINT "ExpenseBatchApproval_approverId_fkey"
  FOREIGN KEY ("approverId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_batchId_parishId_fkey"
  FOREIGN KEY ("batchId", "parishId") REFERENCES "ExpenseBatch"("id", "parishId") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION prevent_expense_delete_after_batch_approval()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD."batchId" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "ExpenseBatchApproval" WHERE "batchId" = OLD."batchId"
  ) THEN
    RAISE EXCEPTION 'Expenses in a batch cannot be deleted after an approver acts'
      USING ERRCODE = '23503';
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER "Expense_prevent_delete_after_batch_approval"
BEFORE DELETE ON "Expense"
FOR EACH ROW
EXECUTE FUNCTION prevent_expense_delete_after_batch_approval();
