import { useReducer } from "react";

// 1. Define the strict UI states
export type UIState = 
  | { status: "IDLE" }
  | { status: "VALIDATING" }
  | { status: "SUBMITTING" }
  | { status: "SUCCESS"; transactionId: string }
  | { status: "ERROR"; message: string };

// 2. Define the actions the user or network can trigger
export type UIAction =
  | { type: "START_VALIDATION" }
  | { type: "SUBMIT" }
  | { type: "PAYMENT_SUCCEEDED"; transactionId: string }
  | { type: "PAYMENT_FAILED"; message: string }
  | { type: "RESET" };

// 3. The Pure Reducer (Our UI transition rules)
const reducer = (state: UIState, action: UIAction): UIState => {
  switch (state.status) {
    case "IDLE":
    case "ERROR":
      if (action.type === "START_VALIDATION") return { status: "VALIDATING" };
      return state;
    
    case "VALIDATING":
      if (action.type === "SUBMIT") return { status: "SUBMITTING" };
      if (action.type === "PAYMENT_FAILED") return { status: "ERROR", message: action.message };
      return state;

    case "SUBMITTING":
      if (action.type === "PAYMENT_SUCCEEDED") return { status: "SUCCESS", transactionId: action.transactionId };
      if (action.type === "PAYMENT_FAILED") return { status: "ERROR", message: action.message };
      return state;

    case "SUCCESS":
      if (action.type === "RESET") return { status: "IDLE" };
      return state;

    default:
      return state;
  }
};

export const usePaymentStateMachine = () => {
  const [state, dispatch] = useReducer(reducer, { status: "IDLE" });
  return { state, dispatch };
};