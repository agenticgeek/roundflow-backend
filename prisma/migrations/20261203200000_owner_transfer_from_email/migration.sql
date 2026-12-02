-- The address that started the transfer, so it can be told when the transfer is accepted. Null on older rows.
ALTER TABLE "OwnerTransfer" ADD COLUMN "fromEmail" TEXT;
