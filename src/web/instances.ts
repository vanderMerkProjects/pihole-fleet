import { createContext, useContext } from 'react';

export interface Instance {
  name: string;
  url: string;
}

export const InstancesContext = createContext<Instance[]>([]);
export const useInstances = () => useContext(InstancesContext);
