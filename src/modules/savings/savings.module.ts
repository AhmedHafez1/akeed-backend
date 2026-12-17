import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module';
import { AuthModule } from '../auth/auth.module';
import { SavingsController } from './savings.controller';
import { SavingsService } from './savings.service';

/** The store's own cost of a refused COD order, set from the dashboard. */
@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [SavingsController],
  providers: [SavingsService],
})
export class SavingsModule {}
