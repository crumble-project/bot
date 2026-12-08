import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { apiRaw } from "@/lib/api";

const identitySchema = z.object({
  authentik: z.boolean(),
  migration: z.boolean(),
});

export const identityQuery = {
  queryKey: ["identity-config"],
  queryFn: async () => {
    const response = await apiRaw("/api/auth/crumble-config");

    return identitySchema.parse(await response.json());
  },
};

export const useIdentity = () => useQuery(identityQuery);
