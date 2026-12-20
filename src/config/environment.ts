export interface DelimaEnvironment {
  demoModeEnabled: boolean;
}

export const delimaEnvironment: DelimaEnvironment = {
  demoModeEnabled:
    process.env.NODE_ENV !== "production" &&
    process.env.NEXT_PUBLIC_DELIMA_ENABLE_DEMO === "true",
};
