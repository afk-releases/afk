# The state bucket and the backup bucket: private, versioned, under their own
# KMS keys, and reached only over TLS. Each backup version is held by Object
# Lock for the retention, so a stolen backup role can't destroy the history.

locals {
  buckets = merge(
    { state = { name = var.state_bucket_name, key = "state", lock = false } },
    { for k, v in { backups = { name = try(var.backup_bucket.name, ""), key = "backups", lock = true } } : k => v if var.backup_bucket != null },
  )
}

resource "aws_s3_bucket" "this" {
  for_each            = local.buckets
  bucket              = each.value.name
  object_lock_enabled = each.value.lock
  tags                = var.tags
}

resource "aws_s3_bucket_ownership_controls" "this" {
  for_each = local.buckets
  bucket   = aws_s3_bucket.this[each.key].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "this" {
  for_each                = local.buckets
  bucket                  = aws_s3_bucket.this[each.key].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "this" {
  for_each = local.buckets
  bucket   = aws_s3_bucket.this[each.key].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "this" {
  for_each = local.buckets
  bucket   = aws_s3_bucket.this[each.key].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.this[each.value.key].arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_policy" "this" {
  for_each = local.buckets
  bucket   = aws_s3_bucket.this[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "TLSOnly"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.this[each.key].arn, "${aws_s3_bucket.this[each.key].arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })

  depends_on = [aws_s3_bucket_public_access_block.this]
}

resource "aws_s3_bucket_object_lock_configuration" "backups" {
  count  = var.backup_bucket == null ? 0 : 1
  bucket = aws_s3_bucket.this["backups"].id
  rule {
    default_retention {
      mode = var.backup_bucket.lock_mode
      days = var.backup_bucket.retention_days
    }
  }

  depends_on = [aws_s3_bucket_versioning.this]
}

# A pruned backup's versions go once the lock has let them go.
resource "aws_s3_bucket_lifecycle_configuration" "backups" {
  count  = var.backup_bucket == null ? 0 : 1
  bucket = aws_s3_bucket.this["backups"].id
  rule {
    id     = "noncurrent"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = var.backup_bucket.retention_days + 1
    }
  }

  depends_on = [aws_s3_bucket_versioning.this]
}
