terraform {
  required_version = ">= 1.10"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.81"
    }
    # Transit encryption, which azurerm can't set (AFK-1796).
    azapi = {
      source  = "azure/azapi"
      version = "~> 2.13"
    }
  }
}
