import {
  ValidatorConstraint,
  type ValidationArguments,
  type ValidatorConstraintInterface,
} from 'class-validator';
import { validateCanonicalTotalPrice } from './canonical-order.rules';

@ValidatorConstraint({ name: 'canonicalOrderTotal' })
export class CanonicalOrderTotalValidator implements ValidatorConstraintInterface {
  validate(value: unknown, { object }: ValidationArguments): boolean {
    const { currency } = object as { currency?: string };
    return (
      typeof value === 'string' &&
      validateCanonicalTotalPrice(value, currency).ok
    );
  }

  defaultMessage(): string {
    return 'totalPrice must be greater than zero with at most 2 decimals, or 3 for LYD.';
  }
}
