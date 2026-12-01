region     = "eu-west-2"
account_id = "111111111111"

# The cluster the Terraform job runs in.
delivering_issuer_url = "https://oidc.eks.eu-west-2.amazonaws.com/id/00000000000000000000000000000000"

# The cell account's bootstrap's terraform_role_arn and cluster_access roles:
# named by value, so either account may be bootstrapped first.
cell_terraform_role_arn = "arn:aws:iam::222222222222:role/afk/afk-example-cell/afk-example-cell-terraform"
cell_access_role_arns = {
  deliverer = "arn:aws:iam::222222222222:role/afk/afk-example-cell/afk-example-cell-access-deliverer"
  operator  = "arn:aws:iam::222222222222:role/afk/afk-example-cell/afk-example-cell-access-operator"
}

access_expires = "2027-01-31T00:00:00Z"

budget_emails = ["ops@example.com"]
