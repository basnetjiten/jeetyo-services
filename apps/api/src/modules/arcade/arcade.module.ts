import { Module } from '@nestjs/common';
import { ArcadeController } from './arcade.controller';
import { ArcadeService } from './arcade.service';
import { TicTacToeController } from './tic-tac-toe.controller';
import { TicTacToeService } from './tic-tac-toe.service';

/** Coin-paid arcade games: Scratch Card, Mega Slots, Three Cups and online Tic-Tac-Toe. */
@Module({
  controllers: [ArcadeController, TicTacToeController],
  providers: [ArcadeService, TicTacToeService],
  exports: [ArcadeService, TicTacToeService],
})
export class ArcadeModule {}
