// Kept by hand: src/lib/openbao-images.test.ts fails until this matches what deploy/hub/openbao/ pins (AFK-14159).

/** The images OpenBao runs on every hub, by digest (AFK-14146): its server, the chart's only workload, and the snapshot and restore jobs' python. */
export const OPENBAO_IMAGES: string[] = [
  "quay.io/openbao/openbao:2.7.3@sha256:ba4b133eb9586630024e71a617e66f37f29cc3534cdd46a6233e098ceded8dc9",
  "python:3.13-alpine@sha256:758d04216452bb905dc25d2c34792b88c111eb4306b754a4cabb655293fca8a5",
];

/** The seal's KMS plugin OpenBao pulls on Azure, as values.yaml names it. */
export const OPENBAO_AZURE_IMAGES: string[] = [
  "ghcr.io/openbao/openbao-plugin-kms-azure:v0.1.0@sha256:7dd89c064f16dcaa8a49b389099edf23439a2b67d2d6871146e598b9b6f96324",
];

/** The seal's KMS plugin OpenBao pulls on EKS, as values-aws.yaml names it. */
export const OPENBAO_AWS_IMAGES: string[] = [
  "ghcr.io/openbao/openbao-plugin-kms-aws:v0.1.0@sha256:fe9fb94872048c9474156c044ea8852bb5c2e968fc9304a3725e4d434b488541",
];

/** Every image deploy/hub/install.sh runs for OpenBao on a hub in that cloud, as the chart's `AFK_HUB_CLOUD` names it. */
export function openbaoImages(cloud: string | undefined): string[] {
  return [...OPENBAO_IMAGES, ...(cloud === "aws" ? OPENBAO_AWS_IMAGES : OPENBAO_AZURE_IMAGES)];
}
